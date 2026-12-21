/// Unsaved editor drafts for workspace files.
///
/// Drafts are plain text, so they follow the same rules as composer drafts
/// (`lib/drafts.ts`): records carry a timestamp and expire, total count and
/// per-draft size are bounded so a huge file edit cannot exhaust the storage
/// quota, and deleting a workspace can drop all of its drafts in one call.
///
/// A small metadata index (`mix:file-drafts:index`) tracks timestamps, sizes
/// and roots so saving a draft does not parse every stored draft on every
/// keystroke. The aggregate byte budget leaves headroom under the usual 5 MB
/// localStorage quota; callers persist through `createFileDraftScheduler` and
/// check the result so a failed write can be surfaced to the user instead of
/// pretending the draft was remembered.
///
/// All access goes through `lib/storage.ts`, so unavailable storage degrades to
/// "no remembered draft" instead of throwing.

import { getString, listKeys, removeKey, setString } from "./storage";

const PREFIX = "mix:file-draft:";
const INDEX_KEY = "mix:file-drafts:index";
export const FILE_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_FILE_DRAFTS = 50;
export const MAX_FILE_DRAFT_CHARS = 1024 * 1024;
/** Aggregate budget for stored draft payloads (well below a ~5 MB quota). */
export const MAX_FILE_DRAFT_TOTAL_BYTES = 4 * 1024 * 1024;
export const FILE_DRAFT_DEBOUNCE_MS = 400;

export type FileDraftSaveResult =
  | { ok: true }
  | { ok: false; reason: "too-large" | "quota" };

interface StoredFileDraft {
  content: string;
  savedAt: number;
  root: string;
  path: string;
}

interface DraftMeta {
  savedAt: number;
  /** UTF-8 byte length of the serialized draft record. */
  bytes: number;
  root: string;
}

type DraftIndex = Record<string, DraftMeta>;

export function fileDraftKey(root: string, path: string): string {
  return `${root}\u0000${path}`;
}

function storageKey(root: string, path: string): string {
  return `${PREFIX}${encodeURIComponent(root)}\u0000${encodeURIComponent(path)}`;
}

function parse(raw: string): StoredFileDraft | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as StoredFileDraft).content === "string" &&
      typeof (parsed as StoredFileDraft).savedAt === "number" &&
      typeof (parsed as StoredFileDraft).root === "string" &&
      typeof (parsed as StoredFileDraft).path === "string"
    ) {
      const record = parsed as StoredFileDraft;
      return record;
    }
  } catch {
    // Corrupt record: treat as absent.
  }
  return null;
}

function utf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function parseIndex(raw: string | null): DraftIndex | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    const index: DraftIndex = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof (value as DraftMeta).savedAt !== "number" ||
        typeof (value as DraftMeta).bytes !== "number" ||
        typeof (value as DraftMeta).root !== "string"
      ) {
        return null;
      }
      index[key] = value as DraftMeta;
    }
    return index;
  } catch {
    return null;
  }
}

function writeIndex(index: DraftIndex): boolean {
  if (Object.keys(index).length === 0) {
    removeKey(INDEX_KEY);
    return true;
  }
  const ok = setString(INDEX_KEY, JSON.stringify(index));
  if (!ok) {
    // Never leave a stale index behind if the write was rejected: the next
    // read rebuilds from the actually stored draft keys.
    removeKey(INDEX_KEY);
  }
  return ok;
}

/** Rebuild the index from existing draft records (first write after upgrade or
 *  if the index was lost/corrupted). Runs rarely, not on every keystroke. */
function rebuildIndex(): DraftIndex {
  const index: DraftIndex = {};
  for (const key of listKeys(PREFIX)) {
    const raw = getString(key, null);
    if (!raw) continue;
    const record = parse(raw);
    if (!record) {
      removeKey(key);
      continue;
    }
    index[key] = {
      savedAt: record.savedAt,
      bytes: utf8Bytes(raw),
      root: record.root,
    };
  }
  writeIndex(index);
  return index;
}

function readIndex(): DraftIndex {
  const raw = getString(INDEX_KEY, null);
  if (raw !== null) {
    const parsed = parseIndex(raw);
    if (parsed) return parsed;
  }
  return rebuildIndex();
}

function removeFromIndex(index: DraftIndex, key: string): boolean {
  if (!(key in index)) return false;
  delete index[key];
  return true;
}

/** Load a remembered unsaved draft, dropping expired records. */
export function loadFileDraft(
  root: string,
  path: string,
  now = Date.now(),
): string | null {
  const key = storageKey(root, path);
  const raw = getString(key);
  if (!raw) return null;
  const record = parse(raw);
  if (!record) {
    removeKey(key);
    const index = readIndex();
    if (removeFromIndex(index, key)) writeIndex(index);
    return null;
  }
  if (now - record.savedAt > FILE_DRAFT_TTL_MS) {
    removeKey(key);
    const index = readIndex();
    if (removeFromIndex(index, key)) writeIndex(index);
    return null;
  }
  return record.content;
}

/** Remember an unsaved draft. Oversized content or a full quota is reported
 *  instead of being swallowed; the previous draft is not replaced on failure. */
export function saveFileDraft(
  root: string,
  path: string,
  content: string,
  now = Date.now(),
): FileDraftSaveResult {
  const key = storageKey(root, path);
  if (content.length > MAX_FILE_DRAFT_CHARS) {
    // Keep any previously persisted draft intact; refusing the oversized save
    // must not destroy the last recoverable edit.
    return { ok: false, reason: "too-large" };
  }
  const record: StoredFileDraft = { content, savedAt: now, root, path };
  const raw = JSON.stringify(record);
  const bytes = utf8Bytes(raw);
  if (bytes > MAX_FILE_DRAFT_TOTAL_BYTES) {
    return { ok: false, reason: "too-large" };
  }

  const index = readIndex();

  // Expire stale records using metadata only.
  for (const [entryKey, meta] of Object.entries(index)) {
    if (now - meta.savedAt > FILE_DRAFT_TTL_MS) {
      removeKey(entryKey);
      delete index[entryKey];
    }
  }

  const previous = index[key];
  const candidates = Object.keys(index)
    .filter((entryKey) => entryKey !== key)
    .sort((a, b) => index[a].savedAt - index[b].savedAt);
  let total = bytes;
  for (const [entryKey, meta] of Object.entries(index)) {
    if (entryKey !== key) total += meta.bytes;
  }
  let count = candidates.length + 1;

  // Enforce count cap and aggregate byte budget, evicting oldest first.
  for (const entryKey of candidates) {
    if (count <= MAX_FILE_DRAFTS && total <= MAX_FILE_DRAFT_TOTAL_BYTES) break;
    const meta = index[entryKey];
    if (!meta) continue;
    removeKey(entryKey);
    delete index[entryKey];
    total -= meta.bytes;
    count -= 1;
  }
  if (total > MAX_FILE_DRAFT_TOTAL_BYTES) {
    if (previous) index[key] = previous;
    writeIndex(index);
    return { ok: false, reason: "too-large" };
  }

  // Write the payload. If the platform quota is tighter than our budget, keep
  // evicting the oldest drafts until it fits (bounded by MAX_FILE_DRAFTS).
  let written = setString(key, raw);
  while (!written) {
    const oldest = Object.keys(index)
      .filter((entryKey) => entryKey !== key && entryKey in index)
      .sort((a, b) => index[a].savedAt - index[b].savedAt)[0];
    if (!oldest) break;
    removeKey(oldest);
    delete index[oldest];
    written = setString(key, raw);
  }
  if (!written) {
    if (previous) index[key] = previous;
    else delete index[key];
    writeIndex(index);
    return { ok: false, reason: "quota" };
  }

  index[key] = { savedAt: now, bytes, root };
  if (!writeIndex(index)) {
    removeKey(key);
    delete index[key];
    // Persist the evictions made to fit even though the new draft failed.
    writeIndex(index);
    return { ok: false, reason: "quota" };
  }
  return { ok: true };
}

export function clearFileDraft(root: string, path: string): void {
  const key = storageKey(root, path);
  removeKey(key);
  const index = readIndex();
  if (removeFromIndex(index, key)) writeIndex(index);
}

/** Remove every draft belonging to one workspace root. */
export function clearFileDraftsForRoot(root: string): number {
  const index = readIndex();
  let removed = 0;
  for (const [key, meta] of Object.entries(index)) {
    if (meta.root === root) {
      removeKey(key);
      delete index[key];
      removed += 1;
    }
  }
  if (removed > 0) writeIndex(index);
  return removed;
}

/** Drop expired drafts on boot so stale edits cannot linger forever. */
export function pruneFileDrafts(now = Date.now()): number {
  const index = readIndex();
  let removed = 0;
  for (const [key, meta] of Object.entries(index)) {
    if (now - meta.savedAt > FILE_DRAFT_TTL_MS) {
      removeKey(key);
      delete index[key];
      removed += 1;
    }
  }
  if (removed > 0) writeIndex(index);
  return removed;
}

/** Number of stored file drafts (including stale records not yet pruned). */
export function countFileDrafts(): number {
  return listKeys(PREFIX).length;
}

/** Remove every file draft. Returns the number removed. */
export function clearFileDrafts(): number {
  const keys = listKeys(PREFIX);
  for (const key of keys) removeKey(key);
  removeKey(INDEX_KEY);
  return keys.length;
}

export interface FileDraftPersistEvent {
  root: string;
  path: string;
  result: FileDraftSaveResult;
}

export interface FileDraftScheduler {
  /** Queue a debounced write; replaces any pending write. */
  schedule: (root: string, path: string, content: string) => void;
  /** Persist a pending write immediately (blur / save / unmount). */
  flush: () => FileDraftPersistEvent | null;
  /** Drop a pending write without persisting it. */
  cancel: () => void;
  hasPending: () => boolean;
}

/** Debounce draft persistence so typing does not serialize the whole document
 *  on every keystroke. `flush()` is synchronous so unmount can call it safely. */
export function createFileDraftScheduler(
  options: {
    delayMs?: number;
    onPersist?: (event: FileDraftPersistEvent) => void;
  } = {},
): FileDraftScheduler {
  const delayMs = options.delayMs ?? FILE_DRAFT_DEBOUNCE_MS;
  let pending: { root: string; path: string; content: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (): FileDraftPersistEvent | null => {
    clearTimer();
    if (!pending) return null;
    const item = pending;
    pending = null;
    const result = saveFileDraft(item.root, item.path, item.content);
    const event: FileDraftPersistEvent = {
      root: item.root,
      path: item.path,
      result,
    };
    options.onPersist?.(event);
    return event;
  };

  const schedule = (root: string, path: string, content: string) => {
    pending = { root, path, content };
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, delayMs);
  };

  const cancel = () => {
    clearTimer();
    pending = null;
  };

  return {
    schedule,
    flush,
    cancel,
    hasPending: () => pending !== null,
  };
}
