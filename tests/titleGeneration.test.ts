import assert from "node:assert/strict";
import test from "node:test";
import { firstMessageTitleConfig, firstMessageTitleSource } from "../src/domains/titles/generation";
import { DEFAULT_SETTINGS } from "../src/lib/settings";

test("title sources strip only a whole skill command and normalize whitespace", () => {
  assert.equal(firstMessageTitleSource(" /plan  hello\n world", "/plan"), "hello world");
  assert.equal(firstMessageTitleSource("/planner task", "/plan"), "/planner task");
  assert.equal(firstMessageTitleSource("/plan", "/plan"), null);
});

test("OpenRouter requires explicit selection and a configured key and model", () => {
  const settings = { ...DEFAULT_SETTINGS, openRouterKey: "secret", openRouterModel: " model " };
  assert.equal(firstMessageTitleConfig({ ...settings, tabTitleProvider: "disabled" }, null), null);
  const enabled = { ...settings, tabTitleProvider: "openRouter" as const };
  assert.equal(firstMessageTitleConfig({ ...enabled, openRouterKey: "" }, null), null);
  assert.deepEqual(firstMessageTitleConfig(enabled, null), { provider: "openRouter", model: "model" });
});
