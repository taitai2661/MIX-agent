/// IME-safe key handling.
///
/// Japanese is the primary UI language, so `Enter` frequently means "confirm
/// this conversion" rather than "submit". The composer has a richer guard that
/// also tracks the time since `compositionend`; every other input needs at
/// least this check before treating Enter as an action.

import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * True while an IME composition is in progress. `isComposing` on the native
 * event is the standards-based signal; `keyCode === 229` is the fallback WebKit
 * and some Windows WebViews still emit during conversion.
 */
export function isImeComposing(event: ReactKeyboardEvent<Element>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/**
 * Guard for Enter-to-act handlers. Call at the top of `onKeyDown`:
 *
 *     if (isImeConfirm(event)) return;
 */
export function isImeConfirm(event: ReactKeyboardEvent<Element>): boolean {
  return event.key === "Enter" && isImeComposing(event);
}
