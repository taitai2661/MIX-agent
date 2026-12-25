import { useMemo } from "react";
import { useBrowser } from "../browser/BrowserProvider";
import { useUi } from "@/lib/ui";
import { Button } from "@/components/ui/button";
import { useActiveRoot } from "@/lib/queries";

export function logTargets(text: string, root: string | null) {
  const urls = new Set<string>();
  const files = new Map<string, { path: string; line: number }>();
  // ANSI SGR sequences in terminal output.
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\u001b\[[0-9;]*m/g, "");
  for (const m of clean.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    try {
      const url = new URL(m[0].replace(/[.,;)]*$/, ""));
      if (
        !url.username &&
        !url.password &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ) {
        url.search = "";
        url.hash = "";
        urls.add(url.href);
      }
    } catch {
      continue;
    }
    if (urls.size >= 4) break;
  }
  if (root)
    for (const m of clean.matchAll(
      /(?:^|[\s(])([\w./@-]+\.[\w]+):(\d+)(?::\d+)?(?=\s|[),:]|$)/gm,
    )) {
      const path = m[1].startsWith(root + "/")
        ? m[1].slice(root.length + 1)
        : m[1].replace(/^\.\//, "");
      const line = Number(m[2]);
      if (
        !path.startsWith("/") &&
        !path.split("/").includes("..") &&
        line > 0 &&
        Number.isSafeInteger(line)
      )
        files.set(path + ":" + line, { path, line });
      if (files.size >= 8) break;
    }
  return { urls: [...urls], files: [...files.values()] };
}
export function LogLinks({ text }: { text: string }) {
  const root = useActiveRoot();
  const targets = useMemo(() => logTargets(text, root), [text, root]);
  const open = useUi((s) => s.openFilePreview);
  if (!targets.files.length && !targets.urls.length) return null;
  return (
    <div className="flex max-h-24 flex-wrap gap-1 overflow-auto">
      {targets.urls.map((url) => (
        <LocalLink key={url} url={url} />
      ))}
      {targets.files.map(({ path, line }) => (
        <Button
          key={path + ":" + line}
          size="sm"
          onClick={() => open(path, line)}
        >
          {path}:{line}
        </Button>
      ))}
    </div>
  );
}
function LocalLink({ url }: { url: string }) {
  const browser = useBrowser();
  const open = useUi((s) => s.openBrowserPanel);
  return (
    <Button
      size="sm"
      onClick={() => {
        open("user");
        void browser.newTab(url);
      }}
    >
      {url}
    </Button>
  );
}
