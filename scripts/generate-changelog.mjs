// Generate both views from the same reviewed notes used by release workflows.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const root = new URL("../", import.meta.url);
const versions = readdirSync(new URL("docs/", root))
  .filter((name) => /^release-notes-v\d+\.\d+\.\d+\.md$/.test(name))
  .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
const releases = versions.map((name) => {
  const notes = readFileSync(new URL("docs/" + name, root), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  const summary = notes
    .split(/^## (?:主なハイライト|主な変更)\s*$/m)[1]
    ?.split(/^## /m)[0]
    .trim();
  if (!summary) throw Error("Missing highlights in " + name);
  const items = summary
    .split(/^### 前回/m)[0]
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map(
      (line) =>
        line.match(/^- \*\*(.+?)\*\*/)?.[1] ?? line.slice(2).split("。")[0],
    );
  if (!items.length) throw Error("Missing bullet points in " + name);
  return { version: name.slice("release-notes-".length, -3), summary, items };
});
function generate(path, contents) {
  const target = new URL(path, root);
  if (process.argv.includes("--check")) {
    if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== contents)
      throw Error(path + " is stale. Run node scripts/generate-changelog.mjs");
  } else writeFileSync(target, contents);
}
generate(
  "CHANGELOG.md",
  "# CHANGELOG\n\n" +
    releases.map((r) => "## " + r.version + "\n\n" + r.summary).join("\n\n") +
    "\n",
);
generate(
  "apps/desktop/ui/src/features/settings/releases.json",
  JSON.stringify(
    releases.map(({ version, items }) => ({ version, items })),
    null,
    2,
  ) + "\n",
);
