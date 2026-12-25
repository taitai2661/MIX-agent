// Session-only to avoid storing paths after a project is closed.
const edited = new Map<string, string[]>();
export function noteEdit(root: string, path: string) {
  edited.set(
    root,
    [path, ...(edited.get(root) ?? []).filter((item) => item !== path)].slice(
      0,
      12,
    ),
  );
}
export function preferredFiles(root: string | null, current: string | null) {
  return root
    ? [...new Set([...(current ? [current] : []), ...(edited.get(root) ?? [])])]
    : [];
}
