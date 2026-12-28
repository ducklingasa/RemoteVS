import { describe, expect, it } from "vitest";
import { applyTheme, effectiveTheme, loadPref, parsePref, savePref, THEME_KEY } from "../pwa/src/theme-core";

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

function fakeDoc() {
  const attrs = new Map<string, string>();
  const meta = new Map<string, string>();
  return {
    attrs,
    meta,
    documentElement: {
      setAttribute: (n: string, v: string) => void attrs.set(n, v),
      removeAttribute: (n: string) => void attrs.delete(n),
    },
    querySelector: () => ({ setAttribute: (n: string, v: string) => void meta.set(n, v) }),
  };
}

describe("theme preference", () => {
  it("parses only light and dark, everything else is auto", () => {
    expect(parsePref("light")).toBe("light");
    expect(parsePref("dark")).toBe("dark");
    for (const v of ["auto", "", "Dark", null, undefined, 3, {}]) expect(parsePref(v)).toBe("auto");
  });

  it("resolves auto from the phone and ignores it for explicit choices", () => {
    expect(effectiveTheme("auto", true)).toBe("dark");
    expect(effectiveTheme("auto", false)).toBe("light");
    expect(effectiveTheme("light", true)).toBe("light");
    expect(effectiveTheme("dark", false)).toBe("dark");
  });
});

describe("theme storage", () => {
  it("round-trips an explicit choice and clears it for auto", () => {
    const s = fakeStorage();
    savePref("dark", s);
    expect(s.data.get(THEME_KEY)).toBe("dark");
    expect(loadPref(s)).toBe("dark");
    savePref("auto", s);
    expect(s.data.has(THEME_KEY)).toBe(false);
    expect(loadPref(s)).toBe("auto");
  });

  it("falls back to auto when storage is missing, corrupt or throws", () => {
    expect(loadPref(undefined)).toBe("auto");
    expect(loadPref(fakeStorage({ [THEME_KEY]: "purple" }))).toBe("auto");
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(loadPref(broken)).toBe("auto");
    expect(() => savePref("light", broken)).not.toThrow();
    expect(() => savePref("auto", broken)).not.toThrow();
  });
});

describe("applyTheme", () => {
  it("sets the attribute and bar colour for explicit choices", () => {
    const d = fakeDoc();
    applyTheme("light", true, d);
    expect(d.attrs.get("data-theme")).toBe("light");
    expect(d.meta.get("content")).toBe("#f8fafc");
    applyTheme("dark", false, d);
    expect(d.attrs.get("data-theme")).toBe("dark");
    expect(d.meta.get("content")).toBe("#0f172a");
  });

  it("removes the attribute for auto and follows the phone for the bar colour", () => {
    const d = fakeDoc();
    applyTheme("dark", true, d);
    applyTheme("auto", false, d);
    expect(d.attrs.has("data-theme")).toBe(false);
    expect(d.meta.get("content")).toBe("#f8fafc");
    applyTheme("auto", true, d);
    expect(d.meta.get("content")).toBe("#0f172a");
  });
});
