import { StrictMode, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUi } from "./ui";
import { PRESENCE_EXIT_MS, usePresenceList } from "./usePresenceList";

const item = (id: string) => ({ id });
const ids = (entries: { item: { id: string }; exiting: boolean }[]) =>
  entries.map((entry) => [entry.item.id, entry.exiting]);

const strictWrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>{children}</StrictMode>
);

describe("usePresenceList", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a removed item until the exit animation ends", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item), 160),
      { initialProps: { values: ["a", "b"] } },
    );

    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", false],
    ]);

    rerender({ values: ["a"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", true],
    ]);

    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(ids(result.current)).toEqual([["a", false]]);
  });

  it("cancels an exit when the item returns before the timer fires", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item), 160),
      { initialProps: { values: ["a", "b"] } },
    );

    rerender({ values: ["a"] });
    rerender({ values: ["a", "b"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", false],
    ]);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", false],
    ]);
  });

  it("uses fresh item data while an earlier removal is still fading", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) =>
        usePresenceList(
          values.map((value) => ({ id: value.id, title: value.title })),
          160,
        ),
      {
        initialProps: {
          values: [
            { id: "a", title: "first" },
            { id: "b", title: "old" },
          ],
        },
      },
    );

    rerender({ values: [{ id: "a", title: "updated" }] });
    expect(result.current[0].item.title).toBe("updated");
    expect(result.current[1]).toMatchObject({
      exiting: true,
      item: { title: "old" },
    });
  });

  it("keeps a removed middle item in its original slot", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item), 160),
      { initialProps: { values: ["a", "b", "c", "d"] } },
    );

    rerender({ values: ["a", "c", "d"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
      ["d", false],
    ]);

    rerender({ values: ["a", "c"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
      ["d", true],
    ]);
  });

  it("does not restart the timer when other tabs change mid-fade", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item), 160),
      { initialProps: { values: ["a", "b"] } },
    );

    rerender({ values: ["a"] }); // b starts fading at t=0
    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender({ values: ["a", "c"] }); // unrelated insert at t=100

    act(() => {
      vi.advanceTimersByTime(60); // t=160: b's original deadline
    });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["c", false],
    ]);
  });

  it("reorders without treating a moved item as a removal", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item)),
      { initialProps: { values: ["a", "b"] } },
    );

    rerender({ values: ["b", "a"] });
    expect(ids(result.current)).toEqual([
      ["b", false],
      ["a", false],
    ]);
    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS + 100);
    });
    expect(ids(result.current)).toEqual([
      ["b", false],
      ["a", false],
    ]);
  });

  it("keeps a single exit copy through StrictMode's double render", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item)),
      { initialProps: { values: ["a", "b"] }, wrapper: strictWrapper },
    );

    rerender({ values: ["a"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", true],
    ]);
    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS);
    });
    expect(ids(result.current)).toEqual([["a", false]]);
  });

  it("skips the exit copy entirely for a zero duration", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item), 0),
      { initialProps: { values: ["a", "b"] } },
    );

    rerender({ values: ["a"] });
    expect(ids(result.current)).toEqual([["a", false]]);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(ids(result.current)).toEqual([["a", false]]);
  });

  it("drops exit copies immediately when reduced motion is on", () => {
    vi.useFakeTimers();
    const previous = useUi.getState().reduceMotion;
    act(() => useUi.setState({ reduceMotion: true }));
    try {
      const { result, rerender } = renderHook(
        ({ values }) => usePresenceList(values.map(item)),
        { initialProps: { values: ["a", "b"] } },
      );
      rerender({ values: ["a"] });
      expect(ids(result.current)).toEqual([["a", false]]);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(ids(result.current)).toEqual([["a", false]]);
    } finally {
      act(() => useUi.setState({ reduceMotion: previous }));
    }
  });

  it("keeps two simultaneous removals in their original slots", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ values }) => usePresenceList(values.map(item)),
      { initialProps: { values: ["a", "b", "c", "d"] } },
    );

    rerender({ values: ["a", "d"] });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["b", true],
      ["c", true],
      ["d", false],
    ]);
    act(() => {
      vi.advanceTimersByTime(PRESENCE_EXIT_MS);
    });
    expect(ids(result.current)).toEqual([
      ["a", false],
      ["d", false],
    ]);
  });
});
