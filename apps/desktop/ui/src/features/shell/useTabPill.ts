import { useLayoutEffect, useState, type RefObject } from "react";

export interface TabPillRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Measure the active tab inside a relatively-positioned strip so a single
 * shared pill can glide between tabs instead of every tab flashing its own
 * background.
 *
 * The pill is absolutely positioned in the same scroll container as the tabs,
 * so its coordinates stay relative to the content and horizontal scrolling
 * needs no extra bookkeeping. Resize observers on the container and every tab
 * keep the pill aligned when labels, fonts or the window width change.
 *
 * `layoutKey` is the strip's structural signature (ids, labels, exiting
 * flags): changing it re-measures even when the active tab itself did not
 * change — e.g. a neighbouring tab finished leaving and shifted this one.
 */
export function useTabPill(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | null,
  layoutKey: string,
): TabPillRect | null {
  const [rect, setRect] = useState<TabPillRect | null>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || activeKey === null) {
      setRect(null);
      return;
    }

    const measure = () => {
      let target: HTMLElement | null = null;
      for (const node of container.querySelectorAll<HTMLElement>(
        "[data-tab-pill]",
      )) {
        if (node.dataset.tabPill === activeKey) {
          target = node;
          break;
        }
      }
      if (!target) {
        setRect(null);
        return;
      }
      const next: TabPillRect = {
        left: target.offsetLeft,
        top: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
      };
      setRect((previous) =>
        previous &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.height === next.height
          ? previous
          : next,
      );
    };

    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const node of container.querySelectorAll<HTMLElement>(
      "[data-tab-pill]",
    )) {
      observer.observe(node);
    }
    return () => observer.disconnect();
  }, [containerRef, activeKey, layoutKey]);

  return rect;
}
