import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserState } from "../src/appTypes";
import {
  browserOverlayUsesNativeHumanChild,
  nativeHumanBrowserOwnerIds,
} from "../src/domains/browser/humanBrowserState";

function overlay(overrides: Partial<BrowserState> = {}): BrowserState {
  return {
    url: "https://example.com/",
    open: true,
    reloadNonce: 1,
    sandbox: false,
    popout: { size: null },
    ...overrides,
  };
}

test("every open browser or protected preview retains a native child", () => {
  assert.equal(browserOverlayUsesNativeHumanChild(overlay()), true);
  assert.equal(browserOverlayUsesNativeHumanChild(overlay({ open: false })), false);
  assert.equal(browserOverlayUsesNativeHumanChild(overlay({ sandbox: true })), true);
  assert.equal(browserOverlayUsesNativeHumanChild(overlay({ url: null })), false);
});

test("owner transitions retire closed children and retain protected previews", () => {
  const owners = nativeHumanBrowserOwnerIds({
    open: overlay(),
    closed: overlay({ open: false }),
    preview: overlay({ sandbox: true }),
  });
  assert.deepEqual([...owners], ["open", "preview"]);
});

test("inactive open owners retain native children for hide-show restoration", () => {
  const owners = nativeHumanBrowserOwnerIds({
    active: overlay({ url: "https://active.example/" }),
    inactive: overlay({ url: "https://inactive.example/" }),
  });
  assert.deepEqual([...owners], ["active", "inactive"]);
});
