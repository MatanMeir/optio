import { describe, it, expect } from "vitest";
import { clip } from "./text-limits.js";

describe("clip", () => {
  it("leaves short text as it is, trimmed", () => {
    expect(clip("  Fixed in abc1234.  ", 400)).toBe("Fixed in abc1234.");
  });

  it("cuts long text back to its last full sentence", () => {
    expect(clip("First sentence here. Second one is far too long to fit", 30)).toBe(
      "First sentence here.…",
    );
  });

  it("cuts back to the last full line", () => {
    expect(clip("**Minor issues**\n- one finding\n- another finding that runs long", 40)).toBe(
      "**Minor issues**\n- one finding…",
    );
  });

  it("cuts mid-text when the only break is too early", () => {
    expect(clip("A. " + "x".repeat(100), 20)).toBe(`A. ${"x".repeat(16)}…`);
  });
});
