import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_DRAFT_TTL_MS,
  MAX_FILE_DRAFTS,
  MAX_FILE_DRAFT_CHARS,
  MAX_FILE_DRAFT_TOTAL_BYTES,
  clearFileDraft,
  clearFileDrafts,
  clearFileDraftsForRoot,
  countFileDrafts,
  createFileDraftScheduler,
  loadFileDraft,
  pruneFileDrafts,
  saveFileDraft,
} from "./fileDrafts";

describe("file drafts", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("round-trips a draft per workspace file", () => {
    saveFileDraft("/repo-a", "src/a.ts", "hello");
    saveFileDraft("/repo-b", "src/a.ts", "other repo");
    expect(loadFileDraft("/repo-a", "src/a.ts")).toBe("hello");
    expect(loadFileDraft("/repo-b", "src/a.ts")).toBe("other repo");
    expect(loadFileDraft("/repo-a", "src/b.ts")).toBeNull();
  });

  it("expires old drafts instead of restoring them forever", () => {
    const now = Date.UTC(2026, 0, 1);
    saveFileDraft("/repo", "src/secret.ts", "token=abc", now);
    expect(
      loadFileDraft("/repo", "src/secret.ts", now + FILE_DRAFT_TTL_MS - 1),
    ).toBe("token=abc");
    expect(
      loadFileDraft("/repo", "src/secret.ts", now + FILE_DRAFT_TTL_MS + 1),
    ).toBeNull();
    expect(countFileDrafts()).toBe(0);
  });

  it("does not persist oversized drafts", () => {
    const huge = "x".repeat(MAX_FILE_DRAFT_CHARS + 1);
    expect(saveFileDraft("/repo", "big.txt", huge)).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(loadFileDraft("/repo", "big.txt")).toBeNull();
  });

  it("keeps a previous draft when a later edit is too large", () => {
    expect(saveFileDraft("/repo", "big.txt", "recoverable")).toEqual({
      ok: true,
    });
    const huge = "x".repeat(MAX_FILE_DRAFT_CHARS + 1);
    expect(saveFileDraft("/repo", "big.txt", huge)).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(loadFileDraft("/repo", "big.txt")).toBe("recoverable");
  });

  it("keeps aggregate stored drafts within the byte budget", () => {
    const now = Date.now();
    const chunk = "x".repeat(850 * 1024);
    for (let i = 0; i < 6; i += 1) {
      expect(saveFileDraft("/repo", `big-${i}.ts`, chunk, now + i)).toEqual({
        ok: true,
      });
    }
    // Oldest drafts are evicted once the 4 MiB aggregate budget would be
    // exceeded; the newest still fits.
    expect(loadFileDraft("/repo", "big-0.ts", now + 10)).toBeNull();
    expect(loadFileDraft("/repo", "big-1.ts", now + 10)).toBeNull();
    expect(loadFileDraft("/repo", "big-5.ts", now + 10)).toBe(chunk);
    let storedBytes = 0;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) ?? "";
      if (!key.startsWith("mix:file-draft:")) continue;
      storedBytes += (localStorage.getItem(key) ?? "").length;
    }
    expect(storedBytes).toBeLessThanOrEqual(MAX_FILE_DRAFT_TOTAL_BYTES);
  });

  it("reports a quota failure instead of claiming the draft was saved", () => {
    const now = Date.now();
    expect(saveFileDraft("/repo", "a.ts", "old", now)).toEqual({ ok: true });
    // Replace the global store itself rather than spying on one instance:
    // jsdom may hand out a fresh Storage wrapper per access (observed on
    // Node 22 CI), which makes `spyOn(localStorage, "setItem")` miss the
    // object `storage.ts` resolves at call time.
    const realStorage = localStorage;
    const throwingStorage: Storage = {
      get length() {
        return realStorage.length;
      },
      clear: () => realStorage.clear(),
      getItem: (key) => realStorage.getItem(key),
      key: (index) => realStorage.key(index),
      removeItem: (key) => realStorage.removeItem(key),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: throwingStorage,
      writable: true,
      configurable: true,
    });
    try {
      expect(saveFileDraft("/repo", "a.ts", "new", now + 1)).toEqual({
        ok: false,
        reason: "quota",
      });
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: realStorage,
        writable: true,
        configurable: true,
      });
    }
    expect(loadFileDraft("/repo", "a.ts", now + 2)).toBe("old");
  });

  it("rebuilds the metadata index from legacy stored drafts", () => {
    const now = Date.now();
    const storageKey = `mix:file-draft:${encodeURIComponent("/repo")}\u0000${encodeURIComponent("legacy.ts")}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        content: "legacy",
        savedAt: now,
        root: "/repo",
        path: "legacy.ts",
      }),
    );
    expect(loadFileDraft("/repo", "legacy.ts", now)).toBe("legacy");
    expect(pruneFileDrafts(now + FILE_DRAFT_TTL_MS + 1)).toBe(1);
  });

  it("debounces persistence and flushes on demand", () => {
    vi.useFakeTimers();
    const events: Array<{ root: string; path: string; ok: boolean }> = [];
    const scheduler = createFileDraftScheduler({
      delayMs: 200,
      onPersist: (event) =>
        events.push({
          root: event.root,
          path: event.path,
          ok: event.result.ok,
        }),
    });
    scheduler.schedule("/repo", "a.ts", "first");
    scheduler.schedule("/repo", "a.ts", "second");
    expect(scheduler.hasPending()).toBe(true);
    vi.advanceTimersByTime(199);
    expect(loadFileDraft("/repo", "a.ts")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(loadFileDraft("/repo", "a.ts")).toBe("second");
    expect(events).toEqual([{ root: "/repo", path: "a.ts", ok: true }]);

    scheduler.schedule("/repo", "a.ts", "third");
    expect(scheduler.flush()).toMatchObject({
      root: "/repo",
      path: "a.ts",
      result: { ok: true },
    });
    expect(loadFileDraft("/repo", "a.ts")).toBe("third");
    expect(scheduler.hasPending()).toBe(false);

    scheduler.schedule("/repo", "a.ts", "fourth");
    scheduler.cancel();
    expect(scheduler.flush()).toBeNull();
    expect(loadFileDraft("/repo", "a.ts")).toBe("third");
  });

  it("evicts oldest drafts beyond the cap", () => {
    const now = Date.now();
    for (let i = 0; i < MAX_FILE_DRAFTS + 5; i += 1) {
      saveFileDraft("/repo", `file-${i}.ts`, `draft ${i}`, now - 1000 + i);
    }
    expect(countFileDrafts()).toBe(MAX_FILE_DRAFTS);
    expect(loadFileDraft("/repo", "file-0.ts", now)).toBeNull();
    expect(loadFileDraft("/repo", `file-${MAX_FILE_DRAFTS + 4}.ts`, now)).toBe(
      `draft ${MAX_FILE_DRAFTS + 4}`,
    );
  });

  it("clears one draft without touching the others", () => {
    saveFileDraft("/repo", "a.ts", "one");
    saveFileDraft("/repo", "b.ts", "two");
    clearFileDraft("/repo", "a.ts");
    expect(loadFileDraft("/repo", "a.ts")).toBeNull();
    expect(loadFileDraft("/repo", "b.ts")).toBe("two");
  });

  it("clears every draft belonging to one workspace root", () => {
    saveFileDraft("/repo-a", "a.ts", "one");
    saveFileDraft("/repo-a", "b.ts", "two");
    saveFileDraft("/repo-b", "a.ts", "three");
    expect(clearFileDraftsForRoot("/repo-a")).toBe(2);
    expect(loadFileDraft("/repo-a", "a.ts")).toBeNull();
    expect(loadFileDraft("/repo-b", "a.ts")).toBe("three");
  });

  it("prunes expired drafts on boot", () => {
    const now = Date.UTC(2026, 0, 1);
    saveFileDraft("/repo", "old.ts", "old", now);
    saveFileDraft("/repo", "fresh.ts", "fresh", now + FILE_DRAFT_TTL_MS);
    const later = now + FILE_DRAFT_TTL_MS + 1;
    expect(pruneFileDrafts(later)).toBe(1);
    expect(loadFileDraft("/repo", "old.ts", later)).toBeNull();
    expect(loadFileDraft("/repo", "fresh.ts", later)).toBe("fresh");
  });

  it("counts and clears every draft", () => {
    saveFileDraft("/repo", "a.ts", "one");
    saveFileDraft("/repo", "b.ts", "two");
    localStorage.setItem("unrelated", "keep me");
    expect(countFileDrafts()).toBe(2);
    expect(clearFileDrafts()).toBe(2);
    expect(countFileDrafts()).toBe(0);
    expect(localStorage.getItem("unrelated")).toBe("keep me");
  });
});
