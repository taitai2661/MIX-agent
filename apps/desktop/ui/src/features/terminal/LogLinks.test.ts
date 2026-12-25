import { it, expect } from "vitest";
import { logTargets } from "./LogLinks";
it("keeps local preview links and workspace line references only", () => {
  expect(
    logTargets(
      "http://localhost:3000/?token=x http://localhost.invalid:3000/ https://user@localhost/\n../x.rs:1 /tmp/x.rs:2 /work/src/a.ts:3:4 src/a.ts:3:4",
      "/work",
    ),
  ).toEqual({
    urls: ["http://localhost:3000/"],
    files: [{ path: "src/a.ts", line: 3 }],
  });
});
