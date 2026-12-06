import { useEffect, useState } from "react";

/**
 * True while any modal dialog overlay covers the window.
 *
 * The browser page is a native Tauri child WebView — an OS-level window that
 * always paints above HTML. A Radix overlay (`fixed inset-0 z-50`) dims the
 * React tree but cannot dim or cover that native window, so without hiding it
 * the page shines through as a bright rectangle while the rest of the app is
 * dimmed (e.g. opening the model picker with the browser pane visible).
 *
 * Dialog overlays (`components/ui/dialog`) and every anchored menu/popover
 * (`components/ui/dropdown-menu`, `components/ui/popover`) carry
 * `data-occludes-native-browser`. Watching the DOM for that attribute keeps
 * this correct for current and future surfaces without threading every
 * picker's local `open` state into the browser panel.
 */
export function useModalOccludesBrowser(): boolean {
  const [occluded, setOccluded] = useState(() =>
    typeof document === "undefined"
      ? false
      : document.querySelector("[data-occludes-native-browser]") !== null,
  );

  useEffect(() => {
    const update = () => {
      setOccluded(
        document.querySelector("[data-occludes-native-browser]") !== null,
      );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-occludes-native-browser"],
    });
    return () => observer.disconnect();
  }, []);

  return occluded;
}
