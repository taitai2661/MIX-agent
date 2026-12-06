/**
 * Outside-click arbitration for the app's non-modal drawers.
 *
 * Radix portals menus and dialogs to `<body>`, so a pointerdown on their
 * content lands outside the drawer's `<aside>` even though the user is still
 * acting on the drawer. A naive `aside.contains(target)` check then unmounts
 * the host before the menu's `onSelect` can run (confirmed on "期限を延長"
 * in the approval inbox and the browser panel menu).
 *
 * Both overlay primitives carry a marker (`data-radix-popper-content-wrapper`
 * for menus, `data-occludes-native-browser` for menus and dialog overlays), so
 * this is a single place to ask "is this click happening inside a layer above
 * the drawer?".
 */
export function isInOverlayPortal(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !!target.closest(
      '[data-radix-popper-content-wrapper], [data-occludes-native-browser], [aria-modal="true"][role="dialog"]',
    )
  );
}
