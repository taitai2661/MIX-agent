/// Attachment chips shown above the textarea plus the drop-target overlay.

import { AlertTriangle, Paperclip, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import type { DraftAttachment } from "./composerTypes";
import { MAX_ATTACHMENTS } from "./useAttachments";

interface ComposerAttachmentsProps {
  attachments: DraftAttachment[];
  /** An explicitly picked model without vision is paired with an image. */
  visionWarning: boolean;
  onRemove: (index: number) => void;
}

export function ComposerAttachments({
  attachments,
  visionWarning,
  onRemove,
}: ComposerAttachmentsProps) {
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-inset/50 px-3 py-2">
      {attachments.map((a, i) => (
        <span
          key={`${a.filename}-${i}`}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 rounded-lg border border-line bg-surface py-1 pl-1.5 pr-0.5 text-xs text-muted",
            "transition-colors duration-(--duration-feedback) hover:border-line-strong",
          )}
        >
          {a.mime_type.startsWith("image/") ? (
            <img
              src={`data:${a.mime_type};base64,${a.data_base64}`}
              alt={a.filename}
              className="size-6 shrink-0 rounded-md object-cover"
            />
          ) : (
            <Paperclip
              size={12}
              className="ms-0.5 shrink-0"
              aria-hidden="true"
            />
          )}
          <span className="max-w-40 truncate text-fg">{a.filename}</span>
          {a.mime_type.startsWith("image/") && visionWarning && (
            <AlertTriangle
              size={12}
              role="img"
              aria-label={t("このモデルは画像入力に対応していません")}
              className="shrink-0 text-warning"
            />
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => onRemove(i)}
            aria-label={`${a.filename} ${t("削除")}`}
            className="shrink-0 text-faint hover:text-fg"
          >
            <X size={13} />
          </Button>
        </span>
      ))}
      <span className="ms-1 self-center font-mono text-2xs text-faint tabular-nums">
        {attachments.length} / {MAX_ATTACHMENTS}
      </span>
    </div>
  );
}

export function ComposerDropOverlay() {
  return (
    <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-brand bg-surface-veil-strong backdrop-blur-xs">
      <Paperclip size={22} className="text-brand" aria-hidden="true" />
      <span className="text-xs font-semibold text-brand">
        {t("ファイルをドロップして添付")}
      </span>
    </div>
  );
}
