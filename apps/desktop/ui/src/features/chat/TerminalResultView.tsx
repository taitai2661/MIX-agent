import { memo, useMemo, useState } from "react";
import { Check, Copy, Timer } from "lucide-react";
import { t } from "@/lib/i18n";
import { appendDraft } from "./draftInsert";
import { Button } from "@/components/ui/button";
import { LogLinks } from "../terminal/LogLinks";
import { Badge } from "@/components/ui/badge";
import { AnsiText } from "@/components/AnsiText";

interface TerminalResultViewProps {
  result: Record<string, unknown> | null | undefined;
}

export const TerminalResultView = memo(function TerminalResultView({
  result,
}: TerminalResultViewProps) {
  const [center, setCenter] = useState(0);
  const [radius, setRadius] = useState(3);
  const [copied, setCopied] = useState(false);

  const res = result && typeof result === "object" ? result : null;
  const stdout = typeof res?.stdout === "string" ? res.stdout : "";
  const stderr = typeof res?.stderr === "string" ? res.stderr : "";
  const exitCode = typeof res?.exit_code === "number" ? res.exit_code : null;
  const startedAt =
    typeof res?.started_at === "string"
      ? new Date(res.started_at).getTime()
      : null;
  const finishedAt =
    typeof res?.finished_at === "string"
      ? new Date(res.finished_at).getTime()
      : null;

  const durationMs =
    startedAt && finishedAt && finishedAt >= startedAt
      ? finishedAt - startedAt
      : null;

  const formattedDuration = useMemo(() => {
    if (durationMs === null) return null;
    if (durationMs < 1000) return `${durationMs}ms`;
    return `${(durationMs / 1000).toFixed(1)}s`;
  }, [durationMs]);

  const outputText = useMemo(
    () => [stdout, stderr].filter(Boolean).join("\n").trim(),
    [stdout, stderr],
  );

  const lines = useMemo(() => outputText.split("\n"), [outputText]);
  const excerpt = lines
    .slice(Math.max(0, center - radius), center + radius + 1)
    .join("\n");
  if (!res) return null;

  const copyOutput = async () => {
    try {
      await navigator.clipboard.writeText(outputText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard write failed
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-line pb-1.5">
        <div className="flex items-center gap-2">
          {exitCode !== null && (
            <Badge tone={exitCode === 0 ? "success" : "danger"} size="sm">
              exit {exitCode}
            </Badge>
          )}
          {formattedDuration && (
            <span className="flex items-center gap-1 font-mono text-faint">
              <Timer size={11} />
              {formattedDuration}
            </span>
          )}
        </div>
        {outputText && (
          <button
            type="button"
            onClick={copyOutput}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-faint transition hover:bg-hover hover:text-fg"
            title={t("出力をコピー")}
          >
            {copied ? (
              <>
                <Check size={12} className="text-success" />
                <span className="text-2xs text-success">
                  {t("コピーしました")}
                </span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span className="text-2xs">{t("コピー")}</span>
              </>
            )}
          </button>
        )}
      </div>

      {outputText && (
        <details>
          <summary className="cursor-pointer text-muted">
            {t("ログを引用")}
          </summary>
          <label>
            {t("対象行")}{" "}
            <input
              type="number"
              min={1}
              max={lines.length}
              value={center + 1}
              onChange={(e) =>
                setCenter(
                  Math.max(
                    0,
                    Math.min(lines.length - 1, Number(e.target.value) - 1),
                  ),
                )
              }
            />
          </label>
          <label>
            {t("前後の行数")}{" "}
            <input
              type="number"
              min={0}
              max={100}
              value={radius}
              onChange={(e) =>
                setRadius(Math.max(0, Math.min(100, Number(e.target.value))))
              }
            />
          </label>
          <pre className="max-h-40 overflow-auto">{excerpt}</pre>
          <Button
            size="sm"
            onClick={() => appendDraft("\n```text\n" + excerpt + "\n```")}
          >
            {t("下書きに追加")}
          </Button>
        </details>
      )}
      {outputText && <LogLinks text={outputText} />}
      <div className="max-h-64 overflow-x-auto overflow-y-auto rounded-md bg-inset p-2 font-mono leading-relaxed whitespace-pre-wrap break-all">
        <AnsiText
          text={outputText}
          empty={<span className="text-faint">{t("（出力なし）")}</span>}
        />
      </div>
    </div>
  );
});
