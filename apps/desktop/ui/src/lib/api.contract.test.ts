/// Contract test for the Tauri IPC facade (`lib/api.ts`).
///
/// No Rust side is needed: it reads `api.ts` from disk (Node `fs`, same
/// approach as `lib/i18n.keys.test.ts`) and asserts three things:
///
///  1. Every command string passed to `invoke()` / `invokeWithTimeout()` in
///     `api.ts` is snake_case. A camelCase command would be rejected by the
///     Rust dispatcher, which registers snake_case names only.
///  2. A pinned allowlist of critical commands still exists in `api.ts`, so a
///     rename fails loudly here instead of only in a packaged build.
///  3. No other `src/**` file calls raw `invoke()` with a command outside the
///     allowlist extracted from `api.ts` — all IPC goes through the facade.
///
/// `invokeWithTimeout` itself is unit-tested below with a mocked transport.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

function resolveSrcRoot(): string {
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.dirname(here));
  } catch {
    // Not a file: URL in this environment; fall back to the cwd walk below.
  }
  candidates.push(path.resolve(process.cwd(), "src"));
  let dir = process.cwd();
  for (let i = 0; i < 6; i += 1) {
    candidates.push(path.join(dir, "src"));
    dir = path.dirname(dir);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "lib", "api.ts"))) return candidate;
  }
  throw new Error(`could not locate ui/src from ${process.cwd()}`);
}

const SRC_ROOT = resolveSrcRoot();

/** `invoke("cmd")`, `invoke<T>("cmd")`, `invokeWithTimeout("cmd", …)`. */
const INVOKE_CALL =
  /\binvoke(?:WithTimeout)?(?:<[^<>]*>)?\(\s*(["'])((?:\\.|(?!\1).)*)\1/g;

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSources(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function extractCommands(code: string): string[] {
  const cmds: string[] = [];
  let match: RegExpExecArray | null;
  INVOKE_CALL.lastIndex = 0;
  while ((match = INVOKE_CALL.exec(code)) !== null) cmds.push(match[2]);
  return cmds;
}

const SNAKE_CASE = /^[a-z][a-z0-9_]*$/;

/** Commands whose disappearance would break a core user flow. */
const PINNED_COMMANDS = [
  "health",
  "list_providers",
  "list_models",
  "create_conversation",
  "send_message",
  "cancel_run",
  "list_pending_approvals",
  "decide_approval",
  "browser_invoke",
  "git_status",
  "get_settings",
  "check_for_update",
] as const;

describe("ipc command contract", () => {
  const apiSource = fs.readFileSync(
    path.join(SRC_ROOT, "lib", "api.ts"),
    "utf8",
  );
  const allowlist = new Set(extractCommands(apiSource));

  it("registers at least the expected command surface", () => {
    expect(allowlist.size).toBeGreaterThan(50);
  });

  it("keeps every facade command snake_case", () => {
    const bad = [...allowlist].filter((cmd) => !SNAKE_CASE.test(cmd));
    expect(bad).toEqual([]);
  });

  it("keeps the pinned critical commands", () => {
    const missing = PINNED_COMMANDS.filter((cmd) => !allowlist.has(cmd));
    expect(missing).toEqual([]);
  });

  it("routes all raw invoke() calls through the facade allowlist", () => {
    const offenders: string[] = [];
    for (const file of listSources(SRC_ROOT)) {
      if (file.endsWith(path.join("lib", "api.ts"))) continue;
      if (/\.test\.tsx?$/.test(file)) continue;
      const code = fs.readFileSync(file, "utf8");
      for (const cmd of extractCommands(code)) {
        if (!allowlist.has(cmd)) {
          const rel = path.relative(SRC_ROOT, file).split(path.sep).join("/");
          offenders.push(`${rel}: ${JSON.stringify(cmd)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

describe("invokeWithTimeout", () => {
  it("resolves with the backend value", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { invokeWithTimeout } = await import("./api");
    vi.mocked(invoke).mockClear().mockResolvedValueOnce("ok");
    await expect(
      invokeWithTimeout("health", undefined, { timeoutMs: 500 }),
    ).resolves.toBe("ok");
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
  });

  it("rejects after the timeout when the backend never replies", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { invokeWithTimeout } = await import("./api");
    vi.mocked(invoke)
      .mockClear()
      .mockImplementationOnce(() => new Promise(() => {}));
    await expect(
      invokeWithTimeout("health", undefined, { timeoutMs: 20 }),
    ).rejects.toThrow(/timed out after 20ms/);
  });

  it("retries a failure and returns the late success", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { invokeWithTimeout } = await import("./api");
    vi.mocked(invoke)
      .mockClear()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("recovered");
    await expect(
      invokeWithTimeout("health", undefined, {
        timeoutMs: 500,
        retries: 1,
        method: "GET",
      }),
    ).resolves.toBe("recovered");
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(2);
  });

  it("forces retries to 0 for a non-GET command unless opted out", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { invokeWithTimeout } = await import("./api");
    vi.mocked(invoke).mockClear().mockRejectedValueOnce(new Error("boom"));
    await expect(
      invokeWithTimeout("send_message", undefined, {
        timeoutMs: 500,
        retries: 2,
      }),
    ).rejects.toThrow("boom");
    // Guard forced retries to 0: exactly one attempt, no replay of the write.
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
  });
});
