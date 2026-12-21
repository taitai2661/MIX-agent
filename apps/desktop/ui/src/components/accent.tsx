import { useSyncExternalStore } from "react";
import { ACCENTS, type AccentTheme } from "@/lib/accent";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useUi } from "@/lib/ui";

/** `system` theme changes only mutate `data-theme` (see lib/theme.ts), so the
 *  swatches have to follow that attribute rather than snapshot it at render. */
function subscribeTheme(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}

function themeSnapshot(): AccentTheme {
  return typeof document !== "undefined" &&
    document.documentElement.dataset.theme === "dark"
    ? "dark"
    : "light";
}

/**
 * A row of colour swatches for the accent ramp.
 *
 * Deliberately not a `<Select>`: the value *is* a colour, so showing the
 * choices as the colours themselves communicates more than a list of names.
 * Each swatch is a real toggle button (`aria-pressed`) inside a labelled
 * group, so the choice is usable and announced without a mouse.
 */
export function AccentPicker() {
  const accent = useUi((state) => state.accent);
  const setAccent = useUi((state) => state.setAccent);
  const theme = useSyncExternalStore<AccentTheme>(
    subscribeTheme,
    themeSnapshot,
    () => "light",
  );

  return (
    <div
      className="flex flex-wrap items-center gap-2.5"
      role="group"
      aria-label={t("アクセントカラーを選択")}
    >
      {ACCENTS.map((option) => {
        const selected = option.id === accent;
        return (
          <button
            key={option.id}
            type="button"
            aria-label={t(option.label)}
            aria-pressed={selected}
            title={t(option.label)}
            onClick={() => setAccent(option.id)}
            className={cn(
              "size-7 shrink-0 cursor-pointer rounded-full border border-line",
              "transition-[transform,box-shadow] duration-(--duration-feedback)",
              "hover:scale-105 active:scale-95",
              selected && "ring-2 ring-brand ring-offset-2 ring-offset-surface",
            )}
            style={{ background: option.palette[theme].brand }}
          />
        );
      })}
    </div>
  );
}
