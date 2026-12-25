import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import { useUi, type View } from "@/lib/ui";
import { t } from "@/lib/i18n";
import { chord } from "@/lib/platform";
import { useRecentConversations } from "@/lib/queries";

function HistoryList({
  back,
  close,
  titles,
}: {
  back: boolean;
  close: () => void;
  titles: Record<View, string>;
}) {
  const stack = useUi((s) => (back ? s.navPast : s.navFuture));
  const recent = useRecentConversations();
  return (
    <div className="max-h-72 w-64 overflow-auto p-1">
      {(back ? [...stack].reverse() : stack).map((loc, index) => {
        const id = loc.conversationId;
        const label =
          loc.view === "settings"
            ? t(titles.settings) + " · " + loc.settingsTab
            : loc.view !== "chat"
              ? t(titles[loc.view])
              : id
                ? recent.data?.items.find((c) => c.id === id)?.title ||
                  id.slice(0, 8)
                : t("新しいスレッド");
        return (
          <button
            type="button"
            key={index}
            className="block w-full truncate rounded-md px-2 py-1.5 text-start text-sm hover:bg-hover focus:bg-hover"
            onClick={() => {
              useUi.getState().jumpHistory((back ? -1 : 1) * (index + 1));
              close();
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
export function HistoryButton({
  back = false,
  titles,
}: {
  back?: boolean;
  titles: Record<View, string>;
}) {
  const disabled = useUi((s) => (back ? s.navPast : s.navFuture).length === 0);
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const label = back ? t("前の画面に戻る") : t("次の画面に進む");
  const Icon = back ? ArrowLeft : ArrowRight;
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open && !disabled}
          title={label + " · " + chord("Mod", back ? "[" : "]")}
          onPointerDown={(e) => {
            cancel();
            if (e.button === 0)
              timer.current = window.setTimeout(() => setOpen(true), 450);
          }}
          onPointerUp={cancel}
          onPointerCancel={cancel}
          onPointerLeave={cancel}
          onContextMenu={(e) => {
            e.preventDefault();
            cancel();
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
            }
          }}
          onClick={() => {
            if (!open) useUi.getState().jumpHistory(back ? -1 : 1);
          }}
        >
          <Icon size={16} />
        </Button>
      </PopoverAnchor>
      <PopoverContent aria-label={label}>
        <HistoryList back={back} close={() => setOpen(false)} titles={titles} />
      </PopoverContent>
    </Popover>
  );
}
