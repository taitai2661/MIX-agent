import type { StateCreator } from "zustand";
import { recordUxEvent } from "../uxEvents";
import type { UiState } from "./mod";

export interface PaletteSlice {
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  /** Global approval inbox. Session-only, like the palette: it is opened to
   *  answer a blocked run, not a panel the user expects to persist. */
  approvalsOpen: boolean;
  setApprovalsOpen: (open: boolean) => void;
  /** The keyboard-shortcut cheat sheet. Session-only (not persisted): it is a
   *  reference the user opens on demand, not a remembered panel. */
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
  /** Force the first-run wizard open for this session.
   *
   * Deliberately *not* persisted. Whether the wizard shows on its own is a
   * question about the installation (has anything been set up yet?), and that
   * answer lives in the backend; this flag only covers "the user just asked to
   * see it again from Settings". Writing it to localStorage would make
   * dismissing the wizard permanent in a way Settings cannot undo.
   */
  onboardingForcedOpen: boolean;
  setOnboardingForcedOpen: (open: boolean) => void;
}

export const createPaletteSlice: StateCreator<UiState, [], [], PaletteSlice> = (
  set,
) => ({
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => {
    if (paletteOpen) recordUxEvent("search_opened", { location: "palette" });
    set({ paletteOpen });
  },
  approvalsOpen: false,
  setApprovalsOpen: (approvalsOpen) => set({ approvalsOpen }),
  shortcutsOpen: false,
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  onboardingForcedOpen: false,
  setOnboardingForcedOpen: (onboardingForcedOpen) =>
    set({ onboardingForcedOpen }),
});
