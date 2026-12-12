import assert from "node:assert/strict";
import test from "node:test";
import {
  closeBrowserState,
  openBrowserState,
  reloadBrowserState,
  toggleBrowserState,
  updateBrowserLocation,
  updateBrowserPopout,
} from "../src/domains/browser/browserState";

const page = { url: "https://example.com/", sandbox: false, artifactId: "artifact" };

test("reopening and replacing a page preserve only its owner's popout settings", () => {
  const size = { width: 680, height: 480 };
  const initial = toggleBrowserState({}, "other");
  const opened = openBrowserState(initial, "a", page);
  const resized = updateBrowserPopout(opened, "a", { size });
  const expanded = updateBrowserPopout(resized, "a", { fullWidth: true });
  const reopened = toggleBrowserState(closeBrowserState(expanded, "a"), "a");
  assert.deepEqual(reopened, expanded);
  const replaced = openBrowserState(reopened, "a", page);
  assert.equal(replaced.a.reloadNonce, 2);
  const preview = openBrowserState(replaced, "a", { url: null, sandbox: true });
  assert.deepEqual(preview.a, {
    url: null, sandbox: true, artifactId: null, open: true, reloadNonce: 3,
    popout: { size, fullWidth: true },
  });
  assert.equal(preview.other, initial.other);
  assert.equal(reloadBrowserState(preview, "a").a.reloadNonce, 4);
});

test("location observations ignore closed owners and clear artifacts only on real navigation", () => {
  const opened = openBrowserState({}, "a", page);
  for (const url of ["https://example.com", "file:///tmp/file", "invalid"]) {
    assert.equal(updateBrowserLocation(opened, "a", url), opened);
  }
  const next = updateBrowserLocation(opened, "a", "https://other.example");
  assert.equal(next.a.url, "https://other.example/");
  assert.equal(next.a.artifactId, null);
  assert.equal(next.a.reloadNonce, opened.a.reloadNonce);
  const closed = closeBrowserState(next, "a");
  assert.equal(updateBrowserLocation(closed, "a", page.url), closed);
});
