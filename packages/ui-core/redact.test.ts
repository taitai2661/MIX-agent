import { describe, expect, it } from "vitest";
import { redactForLog } from "./redact";

describe("redactForLog", () => {
  it("scrubs URL credentials, bearer tokens and provider key prefixes", () => {
    const redacted = redactForLog(
      "https://user:hunter2@example.com Bearer abc.def.ghi ghp_supersecret sk-live-12345",
    );
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("ghp_supersecret");
    expect(redacted).not.toContain("sk-live-12345");
    expect(redacted).toContain("https://[REDACTED]@example.com");
  });

  it("scrubs key=value secrets while keeping the key name", () => {
    const redacted = redactForLog(
      'api_key=plain-value password="quoted secret" token:tok_123',
    );
    expect(redacted).not.toContain("plain-value");
    expect(redacted).not.toContain("quoted secret");
    expect(redacted).not.toContain("tok_123");
    expect(redacted).toContain("api_key=[REDACTED]");
    expect(redacted).toContain("password=[REDACTED]");
  });

  it("leaves ordinary diagnostic text intact", () => {
    expect(
      redactForLog("TypeError: cannot read property 'id' of undefined"),
    ).toBe("TypeError: cannot read property 'id' of undefined");
  });
});
