import { describe, expect, it } from "vitest";
import { receivedBytes, youTubeErrorFrom } from "@/publish/youtube";

describe("receivedBytes", () => {
  it("reads how much of the file arrived", () => {
    expect(receivedBytes("bytes=0-262143")).toBe(262144);
    expect(receivedBytes(null)).toBe(0);
  });
});

describe("youTubeErrorFrom", () => {
  const body = (reason: string, message: string) =>
    JSON.stringify({ error: { message, errors: [{ reason }] } });

  it("asks to connect again only when that helps", () => {
    expect(youTubeErrorFrom(401, "").needsSignIn).toBe(true);
    expect(youTubeErrorFrom(403, body("quotaExceeded", "x")).needsSignIn).toBe(false);
  });

  it("passes on unknown messages without markup, and survives non-JSON replies", () => {
    expect(youTubeErrorFrom(400, body("other", "Bad <b>title</b>")).message).toBe("Bad title");
    expect(youTubeErrorFrom(502, "<html>").message).toContain("502");
  });
});
