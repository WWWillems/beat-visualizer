import { Upload } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { checkExportCapability } from "@/export/capability";
import {
  downloadBlob,
  ExportCancelledError,
  exportFileBaseName,
  type ExportHandle,
  startExport,
} from "@/export/exporter";
import type { Project } from "@/model/types";
import { ASPECT_RATIOS } from "@/model/types";
import {
  googleClientId,
  type GoogleToken,
  isTokenValid,
  loadGoogleIdentity,
  requestGoogleToken,
  revokeGoogleToken,
} from "@/publish/googleAuth";
import {
  createPublishDraft,
  MAX_TITLE_LENGTH,
  type PublishDraft,
  type PublishVisibility,
  toVideoResource,
  validatePublishDraft,
} from "@/publish/metadata";
import {
  fetchChannelName,
  setVideoThumbnail,
  UploadCancelledError,
  uploadVideo,
  type UploadedVideo,
  YouTubeError,
} from "@/publish/youtube";
import { renderProjectFrame } from "@/renderer/thumbnail";
import { useEditorStore } from "@/state/editorStore";
import { useProjectStore } from "@/state/projectStore";
import { useSettingsStore } from "@/state/settingsStore";

/** Moments offered as thumbnail, as fractions of the song. */
const THUMBNAIL_MOMENTS = [0.15, 0.4, 0.65, 0.85];
const THUMBNAIL_PREVIEW_WIDTH = 320;
const THUMBNAIL_WIDTH = 1280;

const VISIBILITY_LABELS: Record<PublishVisibility, string> = {
  private: "Private",
  unlisted: "Unlisted",
  public: "Public",
  scheduled: "Schedule",
};

type Phase =
  | { kind: "editing" }
  | { kind: "rendering"; percent: number }
  | { kind: "uploading"; percent: number }
  | { kind: "finishing" }
  | { kind: "done"; video: UploadedVideo; notes: string[] };

interface Account {
  token: GoogleToken;
  channel: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between text-xs">
        <Label htmlFor={id}>{label}</Label>
        {hint && <span className="tabular-nums text-muted-foreground">{hint}</span>}
      </div>
      {children}
      {error && (
        <p role="alert" className="text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

function ThumbnailPicker({
  project,
  value,
  onChange,
}: {
  project: Project;
  value: number | null;
  onChange: (moment: number | null) => void;
}) {
  const [frames, setFrames] = useState<Record<number, string>>({});

  useEffect(() => {
    let cancelled = false;
    const urls: string[] = [];
    const { analysis } = useEditorStore.getState();
    for (const moment of THUMBNAIL_MOMENTS) {
      void renderProjectFrame(
        project,
        analysis,
        project.duration * moment,
        THUMBNAIL_PREVIEW_WIDTH,
      ).then((blob) => {
        if (cancelled || !blob) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        setFrames((current) => ({ ...current, [moment]: url }));
      });
    }
    return () => {
      cancelled = true;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [project]);

  const optionClass = (selected: boolean) =>
    `aspect-video overflow-hidden rounded-sm border bg-background text-xs ${selected ? "border-foreground ring-1 ring-foreground" : "border-border hover:border-ring"}`;

  return (
    <div className="space-y-1.5">
      <p className="text-sm leading-none font-medium">Thumbnail</p>
      <div className="grid grid-cols-5 gap-2">
        {THUMBNAIL_MOMENTS.map((moment) => (
          <button
            key={moment}
            type="button"
            aria-label={`Frame at ${Math.round(moment * 100)}% of the song`}
            aria-pressed={value === moment}
            className={optionClass(value === moment)}
            onClick={() => onChange(moment)}
          >
            {frames[moment] && <img src={frames[moment]} alt="" className="size-full object-cover" />}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={value === null}
          className={optionClass(value === null)}
          onClick={() => onChange(null)}
        >
          Automatic
        </button>
      </div>
    </div>
  );
}

export function PublishDialog() {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "editing" });
  const [account, setAccount] = useState<Account | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [googleReady, setGoogleReady] = useState(false);
  const [draft, setDraft] = useState<PublishDraft | null>(null);
  const [thumbnail, setThumbnail] = useState<number | null>(THUMBNAIL_MOMENTS[1]);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const hasAudio = useEditorStore((s) => s.audioBuffer !== null);
  const project = useProjectStore((s) => s.project);
  const spec = ASPECT_RATIOS[project.aspectRatio];

  const abortRef = useRef<AbortController | null>(null);
  const exportRef = useRef<ExportHandle | null>(null);
  /** The last render, so a failed upload can be retried without rendering again. */
  const renderRef = useRef<{ blob: Blob; project: Project } | null>(null);
  const draftProjectId = useRef<string | null>(null);

  const busy = phase.kind === "rendering" || phase.kind === "uploading" || phase.kind === "finishing";
  const errors = draft ? validatePublishDraft(draft, Date.now()) : {};
  const canSetThumbnail = project.aspectRatio === "16:9";

  const loadGoogle = useCallback(() => {
    setError(null);
    loadGoogleIdentity().then(
      () => setGoogleReady(true),
      (e: unknown) => setError(messageOf(e)),
    );
  }, []);

  const onOpenChange = (next: boolean) => {
    if (busy) return;
    setOpen(next);
    if (!next) return;
    setPhase({ kind: "editing" });
    setError(null);
    setShowErrors(false);
    if (draftProjectId.current !== project.id) {
      draftProjectId.current = project.id;
      setDraft(createPublishDraft(project, useSettingsStore.getState().appSettings));
    }
    if (googleClientId && !googleReady) loadGoogle();
    void checkExportCapability(spec.width, spec.height).then((result) =>
      setBlocked(result.ok ? null : result.reasons.join(" ")),
    );
  };

  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  const connect = async () => {
    setConnecting(true);
    setError(null);
    try {
      const token = await requestGoogleToken(await loadGoogleIdentity());
      setAccount({ token, channel: await fetchChannelName(token.value) });
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = () => {
    if (account) revokeGoogleToken(account.token);
    setAccount(null);
  };

  const render = async (): Promise<Blob> => {
    if (renderRef.current?.project === project) return renderRef.current.blob;
    renderRef.current = null;
    setPhase({ kind: "rendering", percent: 0 });
    const handle = await startExport(project, "final", ({ frame, totalFrames }) =>
      setPhase({ kind: "rendering", percent: Math.round((frame / totalFrames) * 100) }),
    );
    exportRef.current = handle;
    if (abortRef.current?.signal.aborted) handle.cancel();
    try {
      const blob = await handle.done;
      renderRef.current = { blob, project };
      return blob;
    } finally {
      exportRef.current = null;
    }
  };

  const requireToken = (): string => {
    if (!account || !isTokenValid(account.token)) {
      throw new YouTubeError("Your Google sign-in has expired. Connect again to upload.", true);
    }
    return account.token.value;
  };

  const publish = async () => {
    if (!draft) return;
    setShowErrors(true);
    if (Object.keys(validatePublishDraft(draft, Date.now())).length > 0) return;
    setError(null);
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      requireToken();
      const file = await render();
      // Rendering can take long enough for the sign-in or the chosen time to lapse.
      const token = requireToken();
      const late = validatePublishDraft(draft, Date.now());
      if (late.publishAt) throw new YouTubeError(late.publishAt);

      setPhase({ kind: "uploading", percent: 0 });
      const video = await uploadVideo(token, file, toVideoResource(draft), abort.signal, (fraction) =>
        setPhase({ kind: "uploading", percent: Math.round(fraction * 100) }),
      );

      // The video is on YouTube now: nothing below may look like a failed upload.
      setPhase({ kind: "finishing" });
      const notes: string[] = [];
      const wanted = toVideoResource(draft).status.privacyStatus;
      if (video.privacyStatus && video.privacyStatus !== wanted) {
        notes.push(`YouTube made the video ${video.privacyStatus} instead of ${wanted}.`);
      }
      if (canSetThumbnail && thumbnail !== null) {
        try {
          const image = await renderProjectFrame(
            project,
            useEditorStore.getState().analysis,
            project.duration * thumbnail,
            THUMBNAIL_WIDTH,
          );
          if (!image) throw new Error("The frame could not be rendered.");
          await setVideoThumbnail(token, video.id, image);
        } catch (e) {
          notes.push(`The thumbnail was not set: ${messageOf(e)}`);
        }
      }
      setPhase({ kind: "done", video, notes });
    } catch (e) {
      setPhase({ kind: "editing" });
      if (e instanceof ExportCancelledError || e instanceof UploadCancelledError) return;
      if (e instanceof YouTubeError && e.needsSignIn) setAccount(null);
      setError(messageOf(e));
    } finally {
      abortRef.current = null;
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    exportRef.current?.cancel();
  };

  const update = (change: Partial<PublishDraft>) =>
    setDraft((current) => (current ? { ...current, ...change } : current));

  const renderedFile = renderRef.current?.project === project ? renderRef.current.blob : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm" disabled={!hasAudio}>
          <Upload /> Publish
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        showCloseButton={!busy}
        onKeyDown={(event) => {
          // Keep the editor's window-level shortcuts (play, delete clip) out of the form.
          if ([" ", "Delete", "Backspace"].includes(event.key)) event.stopPropagation();
        }}
      >
        <DialogHeader>
          <DialogTitle>{phase.kind === "done" ? "Uploaded to YouTube" : "Publish to YouTube"}</DialogTitle>
          <DialogDescription>
            {phase.kind === "done"
              ? "YouTube may need a few minutes to process the video."
              : `Renders ${spec.width}x${spec.height} and uploads it to your channel.`}
          </DialogDescription>
        </DialogHeader>

        {!googleClientId ? (
          <p className="rounded-sm border p-3 text-xs">
            Publishing needs a Google client ID. Follow &quot;Publishing to YouTube&quot; in README.md, add
            it to .env.local, and restart the app.
          </p>
        ) : phase.kind === "done" ? (
          <div className="space-y-3 text-sm">
            <a
              className="block underline underline-offset-4"
              href={`https://www.youtube.com/watch?v=${phase.video.id}`}
              target="_blank"
              rel="noreferrer"
            >
              Watch the video
            </a>
            <a
              className="block underline underline-offset-4"
              href={`https://studio.youtube.com/video/${phase.video.id}/edit`}
              target="_blank"
              rel="noreferrer"
            >
              Edit in YouTube Studio
            </a>
            {phase.notes.map((note) => (
              <p key={note} className="text-xs text-muted-foreground">
                {note}
              </p>
            ))}
          </div>
        ) : (
          draft && (
            <>
              <div className="flex items-center justify-between gap-3 rounded-sm border p-3 text-sm">
                {account ? (
                  <>
                    <span className="truncate">{account.channel}</span>
                    <Button variant="outline" size="sm" disabled={busy} onClick={disconnect}>
                      Disconnect
                    </Button>
                  </>
                ) : (
                  <>
                    <span className="text-muted-foreground">No channel connected</span>
                    <Button
                      size="sm"
                      disabled={connecting || busy}
                      onClick={googleReady ? () => void connect() : loadGoogle}
                    >
                      {connecting ? "Connecting…" : "Connect YouTube"}
                    </Button>
                  </>
                )}
              </div>

              <fieldset disabled={busy} className="min-w-0 space-y-4">
                <Field
                  id="publish-title"
                  label="Title"
                  hint={`${draft.title.trim().length} of ${MAX_TITLE_LENGTH}`}
                  error={showErrors ? errors.title : undefined}
                >
                  <Input
                    id="publish-title"
                    value={draft.title}
                    onChange={(e) => update({ title: e.target.value })}
                  />
                </Field>
                <Field
                  id="publish-description"
                  label="Description"
                  error={showErrors ? errors.description : undefined}
                >
                  <Textarea
                    id="publish-description"
                    rows={4}
                    value={draft.description}
                    onChange={(e) => update({ description: e.target.value })}
                  />
                </Field>
                <Field
                  id="publish-tags"
                  label="Tags, separated by commas"
                  error={showErrors ? errors.tags : undefined}
                >
                  <Input
                    id="publish-tags"
                    value={draft.tags}
                    onChange={(e) => update({ tags: e.target.value })}
                  />
                </Field>
                {canSetThumbnail && (
                  <ThumbnailPicker project={project} value={thumbnail} onChange={setThumbnail} />
                )}
                <div className="grid grid-cols-2 gap-3">
                  <Field id="publish-visibility" label="Who can see it">
                    <Select
                      value={draft.visibility}
                      onValueChange={(value) => update({ visibility: value as PublishVisibility })}
                    >
                      <SelectTrigger id="publish-visibility" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(VISIBILITY_LABELS).map(([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  {draft.visibility === "scheduled" && (
                    <Field
                      id="publish-at"
                      label="Goes public at"
                      error={showErrors ? errors.publishAt : undefined}
                    >
                      <Input
                        id="publish-at"
                        type="datetime-local"
                        className="scheme-dark"
                        value={draft.publishAt}
                        onChange={(e) => update({ publishAt: e.target.value })}
                      />
                    </Field>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    id="publish-kids"
                    checked={draft.madeForKids}
                    onCheckedChange={(madeForKids) => update({ madeForKids })}
                  />
                  <Label htmlFor="publish-kids" className="text-xs">
                    This video is made for kids
                  </Label>
                </div>
              </fieldset>

              {(phase.kind === "rendering" || phase.kind === "uploading") && (
                <div className="space-y-1.5">
                  <Progress value={phase.percent} />
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {phase.kind === "rendering" ? "Rendering" : "Uploading"}… {phase.percent}%
                  </p>
                </div>
              )}
              {phase.kind === "finishing" && (
                <p className="text-xs text-muted-foreground">Uploaded. Setting the thumbnail…</p>
              )}
            </>
          )
        )}

        {(error ?? blocked) && phase.kind !== "done" && googleClientId && (
          <p role="alert" className="rounded-sm border p-3 text-xs">
            {error ?? blocked}
          </p>
        )}

        <DialogFooter>
          {phase.kind === "rendering" || phase.kind === "uploading" ? (
            <Button variant="outline" size="sm" onClick={cancel}>
              Cancel
            </Button>
          ) : phase.kind === "done" || !googleClientId ? (
            <Button size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          ) : (
            <>
              {renderedFile && !busy && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => downloadBlob(renderedFile, `${exportFileBaseName(project)}.mp4`)}
                >
                  Save file
                </Button>
              )}
              <Button
                size="sm"
                disabled={busy || !account || blocked !== null}
                onClick={() => void publish()}
              >
                {renderedFile ? "Upload" : "Render and upload"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
