/**
 * Collect pasted images synchronously, while the paste event is still being
 * dispatched. `preventDefault()` is only effective inside that same tick, so
 * the caller must be able to decide before any async file reading starts.
 * `clipboardData.files` covers Explorer/Finder drops; a screenshot copied with
 * PrintScreen / Cmd-Shift-Ctrl-4 usually arrives only as an `items` entry with
 * an empty `files` list, hence both sources are read and de-duplicated.
 */
export function collectPasteImages(e: {
  clipboardData?: DataTransfer | null;
}): File[] {
  const dt = e.clipboardData;
  if (!dt) return [];
  const fromFiles = [...(dt.files ?? [])].filter((f) =>
    f.type.startsWith("image/"),
  );
  const fromItems: File[] = [];
  if (typeof dt.items !== "undefined") {
    for (const item of [...dt.items]) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) fromItems.push(f);
      }
    }
  }
  const seen = new Set<string>();
  return [...fromFiles, ...fromItems].filter((f) => {
    const key = `${f.name}:${f.size}:${f.lastModified}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
