import { afterEach, describe, expect, it } from "vitest";
import { SGR, paint, setStyleEnabled, styleEnabled, visibleWidth } from "../src/style.js";

describe("style — colour that knows it is made of zero-width bytes", () => {
  afterEach(() => setStyleEnabled(undefined)); // back to whatever the environment says

  it("paint wraps the text in the codes, joined by ;, and closes with a reset", () => {
    setStyleEnabled(true);
    expect(paint("x", SGR.cyan)).toBe("\x1b[36mx\x1b[0m");
    expect(paint("x", SGR.bold, SGR.blue)).toBe("\x1b[1;34mx\x1b[0m");
  });

  it("with colour off, paint returns the text untouched — no escapes at all", () => {
    setStyleEnabled(false);
    expect(paint("x", SGR.cyan)).toBe("x");
    expect(paint("x", SGR.bold, SGR.blue)).toBe("x");
  });

  it("an empty string is never wrapped — a bare escape pair would be pure noise", () => {
    setStyleEnabled(true);
    expect(paint("", SGR.cyan)).toBe("");
  });

  it("visibleWidth counts columns, not bytes: escape sequences are free", () => {
    expect(visibleWidth("abc")).toBe(3);
    expect(visibleWidth("\x1b[36mabc\x1b[0m")).toBe(3);
    expect(visibleWidth("\x1b[1;34m❯ \x1b[0m")).toBe(2);
    expect(visibleWidth("\x1b[2m… 9 more\x1b[0m")).toBe(8); // …, space, 9, space, m, o, r, e
    expect(visibleWidth("")).toBe(0);
    expect(visibleWidth("\x1b[36m\x1b[0m")).toBe(0); // styled nothing
  });

  it("visibleWidth survives a multi-code sequence and a 256-colour one", () => {
    expect(visibleWidth("\x1b[38;5;39mx\x1b[0m")).toBe(1);
    expect(visibleWidth("\x1b[1;38;5;39;4mx\x1b[0m")).toBe(1);
  });

  it("off by default when the environment says nothing", () => {
    setStyleEnabled(undefined);
    // vitest's stdout is not a TTY, so the environment says no colour
    expect(styleEnabled()).toBe(false);
  });
});
