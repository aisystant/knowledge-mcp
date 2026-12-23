import { describe, expect, it } from "vitest";
import { isClosedToPlatform } from "./platform-closed.js";

describe("isClosedToPlatform", () => {
  it("closes a file only by the field in its header", () => {
    expect(isClosedToPlatform("---\nname: a\nplatform: closed\n---\nТело.\n")).toBe(true);
    expect(isClosedToPlatform("\uFEFF---\r\nplatform: 'closed'  # owner's choice\r\n---\r\n")).toBe(true);
    expect(isClosedToPlatform("---\nPlatform: Closed\n---\n")).toBe(true);
    // The same words in the body, another value, or no header close nothing.
    expect(isClosedToPlatform("---\nname: a\n---\nplatform: closed\n")).toBe(false);
    expect(isClosedToPlatform("---\nplatform: open\n---\n")).toBe(false);
    expect(isClosedToPlatform("---\nplatform: closed-ish\n---\n")).toBe(false);
    expect(isClosedToPlatform("platform: closed\n")).toBe(false);
    // A header that never ends is not a header.
    expect(isClosedToPlatform("---\nplatform: closed\n")).toBe(false);
    // A permission next to the closure does not open the file: closure wins (DP.ARCH.015 §3.4).
    expect(isClosedToPlatform("---\ninfocore: all-agents\nplatform: closed\n---\n")).toBe(true);
  });
});
