import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeAll, describe, expect, it } from "vitest";
import { setLanguage } from "@/lib/i18n";
import { GitDiffBody } from "./ChangesPanel";

beforeAll(() => setLanguage("ja"));

function unified(count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `diff --git a/file${i}.ts b/file${i}.ts\n--- a/file${i}.ts\n+++ b/file${i}.ts\n@@ -1 +1 @@\n-old\n+new\n`,
  ).join("");
}

function renderBody(count: number) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <GitDiffBody unified={unified(count)} />
    </QueryClientProvider>,
  );
}

describe("GitDiffBody file cap", () => {
  it("shows the first 50 files and reports the rest", () => {
    renderBody(52);

    expect(screen.getByText("2件を省略しました")).toBeInTheDocument();
    expect(screen.getByText("file0.ts")).toBeInTheDocument();
    expect(screen.getByText("file49.ts")).toBeInTheDocument();
    expect(screen.queryByText("file50.ts")).toBeNull();
  });

  it("does not show an omission note when everything fits", () => {
    renderBody(2);

    expect(screen.queryByText(/件を省略しました/)).toBeNull();
  });
});
