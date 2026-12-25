import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setLanguage } from "@/lib/i18n";
import { useUi } from "@/lib/ui";
import type { RunUsage } from "@/lib/types";
import { ContextMeter } from "./ContextMeter";

const usage: RunUsage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  context_tokens: 32_000,
  context_window: 128_000,
  estimated_cost_usd: null,
};

beforeAll(() => setLanguage("ja"));

afterEach(() => {
  cleanup();
  useUi.setState({ rightPanel: "none" });
});

describe("ContextMeter", () => {
  it("shows occupancy and opens the usage panel", () => {
    render(<ContextMeter usage={usage} />);
    const button = screen.getByRole("button", { name: /コンテキスト 25%/ });
    expect(button).toHaveTextContent("25%");
    fireEvent.click(button);
    expect(useUi.getState().rightPanel).toBe("usage");
  });

  it("falls back to the selected model's window", () => {
    render(
      <ContextMeter
        usage={{ ...usage, context_window: 0 }}
        modelWindow={64_000}
      />,
    );
    expect(
      screen.getByRole("button", { name: /コンテキスト 50%/ }),
    ).toBeInTheDocument();
  });

  it("keeps an unknown reading until usage is available", () => {
    const { container } = render(<ContextMeter usage={null} />);
    expect(container).toHaveTextContent("—%");
  });
});
