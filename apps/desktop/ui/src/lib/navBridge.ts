/// One-line bridge between the navigation setters and the history slice.
///
/// `surface.ts` and `thread.ts` call `noteNavigation()` after every navigation
/// mutation, while `nav.ts` owns the history stack. Keeping the callback in
/// its own module avoids a runtime import cycle between those slices.

type Driver = () => void;

let driver: Driver | null = null;

export function setNavDriver(next: Driver | null): void {
  driver = next;
}

export function noteNavigation(): void {
  driver?.();
}
