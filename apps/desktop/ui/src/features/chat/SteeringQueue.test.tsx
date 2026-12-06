import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { setLanguage } from "@/lib/i18n";
import { createTimeline } from "@/lib/runEvents";
import { useRunEvents } from "@/lib/runStore";
import { reportSteeringSubmission, SteeringQueue } from "./SteeringQueue";

const listSteering = vi.fn(async () => [{ seq: 1, content: "修正して" }]);
const updateSteering = vi.fn(
  async (_runId: string, _seq: number, _content: string) => true,
);
const removeSteering = vi.fn(async (_runId: string, _seq: number) => true);
const steerRun = vi.fn(async (_runId: string, _content: string) => true);

vi.mock("@/lib/api", () => ({
  api: {
    steerRun: (runId: string, content: string) => steerRun(runId, content),
    listSteering: () => listSteering(),
    updateSteering: (runId: string, seq: number, content: string) =>
      updateSteering(runId, seq, content),
    removeSteering: (runId: string, seq: number) => removeSteering(runId, seq),
  },
}));

beforeAll(() => setLanguage("ja"));

beforeEach(() => {
  vi.clearAllMocks();
  useRunEvents.setState({
    byConversation: {
      c1: {
        runId: "r1",
        timeline: { ...createTimeline("r1"), status: "running" },
      },
    },
  });
});

function renderQueue() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <SteeringQueue conversationId="c1" />
      </QueryClientProvider>,
    ),
  };
}

describe("SteeringQueue", () => {
  it("lists messages waiting for the next turn", async () => {
    renderQueue();
    expect(await screen.findByText("修正して")).toBeInTheDocument();
    expect(listSteering).toHaveBeenCalled();
  });

  it("rewrites a queued message before it is sent", async () => {
    renderQueue();
    await screen.findByText("修正して");
    fireEvent.click(screen.getByRole("button", { name: "指示を編集" }));
    const input = screen.getByRole("textbox", { name: "指示を編集" });
    fireEvent.change(input, { target: { value: "別の修正" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(updateSteering).toHaveBeenCalledWith("r1", 1, "別の修正"),
    );
  });

  it("removes a queued message", async () => {
    renderQueue();
    await screen.findByText("修正して");
    fireEvent.click(screen.getByRole("button", { name: "指示を削除" }));
    await waitFor(() => expect(removeSteering).toHaveBeenCalledWith("r1", 1));
  });

  it("shows a submitted message immediately and reconciles it with the poll", async () => {
    const { client } = renderQueue();
    await screen.findByText("修正して");

    // The first poll after submission still shows the pre-steer snapshot.
    listSteering.mockResolvedValue([{ seq: 1, content: "修正して" }]);
    await act(async () => {
      // ChatPane reports the submission before calling api.steerRun.
      reportSteeringSubmission("r1", "緊急修正");
      await api.steerRun("r1", "緊急修正");
    });
    expect(steerRun).toHaveBeenCalledWith("r1", "緊急修正");
    expect(screen.getByText("緊急修正")).toBeInTheDocument();
    expect(screen.getByText("送信中…")).toBeInTheDocument();
    expect(
      screen.getByText("2件の指示を次のターンで送信します"),
    ).toBeInTheDocument();

    // The next poll reports the queued message; the optimistic row must give
    // way to the authoritative one rather than rendering a duplicate.
    listSteering.mockResolvedValue([
      { seq: 1, content: "修正して" },
      { seq: 2, content: "緊急修正" },
    ]);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["steering", "r1"] });
    });
    await waitFor(() => expect(screen.queryByText("送信中…")).toBeNull());
    expect(screen.getAllByText("緊急修正")).toHaveLength(1);
  });
});
