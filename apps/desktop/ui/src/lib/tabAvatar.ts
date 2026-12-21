/** Stable visual identity for a browser tab, derived from its host. */

const AVATAR_TONES = [
  "bg-avatar-1",
  "bg-avatar-2",
  "bg-avatar-3",
  "bg-avatar-4",
  "bg-avatar-5",
  "bg-avatar-6",
];

/** One deterministic letter + colour per host; no network favicon fetch.
 *
 *  Fetching `/favicon.ico` from the WebView would bypass the browser's egress
 *  gate, so a page could make the app dial a private address via
 *  `<link rel="icon">`. The host text is enough to tell tabs apart.
 */
export function tabAvatar(url: string | null): {
  label: string;
  tone: string;
} {
  if (!url || url === "about:blank") return { label: "", tone: "" };
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    // Keep the raw string; a malformed URL still gets a stable avatar.
  }
  const label = (host[0] ?? "?").toUpperCase();
  let hash = 0;
  for (let i = 0; i < host.length; i += 1) {
    hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  }
  return { label, tone: AVATAR_TONES[hash % AVATAR_TONES.length] };
}
