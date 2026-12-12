import assert from "node:assert/strict";
import test from "node:test";
import { resolveRightPaneLayout, resolveStageInput } from "../src/lib/rightPaneLayout";

const single = {
  width: 470,
  collapsed: false,
  splitRightPaneMode: false,
  splitOverlayTranscriptMode: false,
  transcriptExpanded: false,
  activePaneHasTurnSidebar: true,
  hasTurnSurfaces: true,
  hasDockedLeaves: false,
};

test("a global transcript reserves its grid column through expand until collapse", () => {
  const docked = resolveRightPaneLayout(single);
  assert.equal(docked.hasGlobalTurnSidebar, true);
  assert.equal(docked.activeWidth, single.width);
  assert.equal(docked.inlineWidth, 0);
  assert.equal(docked.browserGeometryRevision, single.width);
  const expanded = resolveRightPaneLayout({ ...single, transcriptExpanded: true });
  assert.equal(expanded.reservedWidth, single.width);
  assert.equal(expanded.browserGeometryRevision, -1);
  const collapsed = resolveRightPaneLayout({ ...single, collapsed: true, transcriptExpanded: true });
  assert.equal(collapsed.activeTranscriptVisibleExpanded, false);
  assert.equal(collapsed.reservedWidth, 0);
  assert.equal(collapsed.browserGeometryRevision, 0);
});

test("stacked transcripts share an inline strip even when the active terminal has none", () => {
  const stack = { ...single, splitRightPaneMode: true };
  const layout = resolveRightPaneLayout({ ...stack, activePaneHasTurnSidebar: false });
  assert.equal(layout.hasGlobalTurnSidebar, false);
  assert.equal(layout.inlineWidth, single.width);
  assert.equal(layout.reservedWidth, single.width);
  assert.equal(layout.activeWidth, 0);
  assert.equal(resolveRightPaneLayout(stack).activeWidth, single.width);
  assert.equal(resolveRightPaneLayout({ ...stack, transcriptExpanded: true }).activeWidth, 0);
});

test("nested full-width leaves retain their inset under an expanded overlay", () => {
  const nested = {
    ...single, splitOverlayTranscriptMode: true, hasTurnSurfaces: false,
    hasDockedLeaves: true, transcriptExpanded: true,
  };
  const layout = resolveRightPaneLayout(nested);
  assert.equal(layout.dockedTranscriptReserved, true);
  assert.equal(layout.inlineWidth, single.width);
  assert.equal(layout.hasVisibleRightBar, false);
  const collapsed = resolveRightPaneLayout({ ...nested, collapsed: true });
  assert.equal(collapsed.activeTranscriptVisibleExpanded, true);
  assert.equal(collapsed.reservedWidth, 0);
  assert.equal(collapsed.inlineWidth, 0);
});

test("only the open browser requests browser Escape routing", () => {
  const idle = { modalOpen: false, readerOpen: false, transcriptExpanded: false, browser: undefined };
  const browser = { url: null, open: true, sandbox: false, reloadNonce: 0 };
  assert.deepEqual(resolveStageInput({ ...idle, browser }), {
    browserCapturesStage: true, stageCovered: true,
  });
  assert.equal(resolveStageInput({ ...idle, browser: { ...browser, open: false } }).stageCovered, false);
  for (const key of ["readerOpen", "modalOpen", "transcriptExpanded"]) {
    assert.deepEqual(resolveStageInput({ ...idle, [key]: true }), {
      browserCapturesStage: false, stageCovered: true,
    });
  }
});
