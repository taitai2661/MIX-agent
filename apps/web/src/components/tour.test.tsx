import { beforeEach, expect, it } from "vitest";
import { setLanguage } from "@/app/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { Tour } from "./tour";

beforeEach(() => setLanguage("ja"));

it("renders the first onboarding step with navigation controls", () => {
  const html = renderToStaticMarkup(<Tour onClose={() => {}} />);
  expect(html).toContain("チャット");
  expect(html).toContain("次へ");
  expect(html).toContain("スキップ");
});
