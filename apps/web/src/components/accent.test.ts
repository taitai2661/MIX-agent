import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function createStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function createDocument() {
  const props: Record<string, string> = {};
  return {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        props,
        setProperty: (name: string, value: string) =>
          void (props[name] = value),
        getPropertyValue: (name: string) => props[name] ?? "",
      },
      lang: "",
    },
  };
}

describe("accent color", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("localStorage", createStorage());
    vi.stubGlobal("document", createDocument());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the shared blue default and applies it per theme", async () => {
    const accent = await import("./accent");
    expect(accent.getAccent()).toBe("blue");

    accent.applyAccent("light");
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
      "#3b6ef0",
    );
    expect(
      document.documentElement.style.getPropertyValue("--accent-soft"),
    ).toBe("rgba(59, 110, 240, 0.1)");

    accent.applyAccent("dark");
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
      "#6f96ff",
    );
    expect(
      document.documentElement.style.getPropertyValue("--accent-soft"),
    ).toBe("rgba(111, 150, 255, 0.16)");
  });

  it("persists a selected accent and applies it immediately", async () => {
    document.documentElement.dataset.theme = "dark";
    const accent = await import("./accent");
    accent.setAccent("violet");

    expect(accent.getAccent()).toBe("violet");
    expect(localStorage.getItem("mix-agent-accent")).toBe("violet");
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
      "#b58cf5",
    );
  });

  it("restores a saved accent and ignores unknown values", async () => {
    localStorage.setItem("mix-agent-accent", "green");
    let accent = await import("./accent");
    expect(accent.getAccent()).toBe("green");

    vi.resetModules();
    localStorage.setItem("mix-agent-accent", "not-a-color");
    accent = await import("./accent");
    expect(accent.getAccent()).toBe("blue");
  });
});
