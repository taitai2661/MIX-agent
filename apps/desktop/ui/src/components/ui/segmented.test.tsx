import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Segmented, SegmentedOption } from "./segmented";

function renderGroup(selected: string, onSelect = vi.fn()) {
  render(
    <Segmented aria-label="表示">
      <SegmentedOption
        value="all"
        selected={selected === "all"}
        onSelect={onSelect}
      >
        すべて
      </SegmentedOption>
      <SegmentedOption
        value="mine"
        selected={selected === "mine"}
        onSelect={onSelect}
      >
        自分のみ
      </SegmentedOption>
    </Segmented>,
  );
  return onSelect;
}

describe("Segmented", () => {
  it("is a plain group of toggle buttons, not an unimplemented radiogroup", () => {
    renderGroup("all");

    expect(screen.getByRole("group", { name: "表示" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();

    const [all, mine] = screen.getAllByRole("button");
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(mine).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps every option as its own tab stop and selects on click", async () => {
    const user = userEvent.setup();
    const onSelect = renderGroup("all");

    const buttons = screen.getAllByRole("button");
    // No roving tabindex: the control promises only what it implements.
    expect(buttons.every((button) => !button.hasAttribute("tabindex"))).toBe(
      true,
    );

    await user.click(buttons[1]!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("mine");
  });
});
