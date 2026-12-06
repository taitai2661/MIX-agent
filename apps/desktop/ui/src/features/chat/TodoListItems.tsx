import { CheckCircle2 } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/cn";
import type { TodoItem } from "@/lib/runEvents";

/** How much of the plan is done. Shared so every surface shows the same count. */
export function todoProgress(items: TodoItem[]): number {
  return items.filter((item) => item.status === "completed").length;
}

/**
 * The checklist rows themselves.
 *
 * The activity panel, the live transcript block and the persisted message row
 * used to repeat this markup three times, which is why the pending square was
 * 12px on one surface and 10px on the others. Layout stays with each surface;
 * only the row rendering lives here.
 */
export function TodoListItems({
  items,
  dense = false,
}: {
  items: TodoItem[];
  dense?: boolean;
}) {
  return (
    <ul
      className={cn(
        "m-0 flex list-none flex-col p-0",
        dense ? "gap-1" : "gap-1.5",
      )}
    >
      {items.map((item) => (
        <li
          key={item.id}
          className={cn(
            "flex items-start",
            dense ? "gap-1.5 text-2xs" : "gap-2 text-xs leading-5",
          )}
        >
          <span className="mt-0.5 shrink-0">
            {item.status === "completed" ? (
              <CheckCircle2 size={dense ? 11 : 12} className="text-success" />
            ) : item.status === "in_progress" ? (
              <Spinner size={dense ? 10 : 12} className="text-warning" />
            ) : (
              <span
                className={cn(
                  "block rounded-sm border border-line",
                  dense ? "size-2.5" : "size-3",
                )}
              />
            )}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1",
              item.status === "completed"
                ? "text-faint line-through"
                : "text-fg",
            )}
          >
            {item.content}
          </span>
        </li>
      ))}
    </ul>
  );
}
