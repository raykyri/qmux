import { transitionViewport, followsLatest } from "../src/domains/transcript/model/viewport";
import assert from "node:assert/strict";
import test from "node:test";
import {
  captureTranscriptScrollPosition,
  transcriptUserMessageIndex,
  createTranscriptScrollCaptureSlot,
  shouldPersistTranscriptScroll,
  transcriptPointerDownSignalsScrollIntent,
  transcriptRestoreHasSettled,
  transcriptScrollKeySignalsIntent,
  transcriptScrollRestoreTop,
} from "../src/lib/transcriptScroll";

test("tab capture saves the outgoing expanded transcript before replacement", () => {
  const slot = createTranscriptScrollCaptureSlot();
  const captures: string[] = [];
  const unregisterExpanded = slot.register(() => captures.push("expanded"));

  slot.capture();
  assert.deepEqual(captures, ["expanded"]);

  const unregisterIncoming = slot.register(() => captures.push("incoming"));
  unregisterExpanded();
  slot.capture();
  assert.deepEqual(captures, ["expanded", "incoming"]);

  unregisterIncoming();
  slot.capture();
  assert.deepEqual(captures, ["expanded", "incoming"]);
});

test("a near-tail position keeps its exact offset across a tab round-trip", () => {
  const saved = captureTranscriptScrollPosition(
    { scrollTop: 850, scrollHeight: 1_000, clientHeight: 100 },
    false,
    100,
  );

  assert.equal(saved.stuck, true, "near-tail content should still live-follow");
  assert.equal(saved.atEnd, false, "near-tail is not the physical end");
  assert.equal(transcriptScrollRestoreTop(saved, 1_000), 850);
});

test("a pinned sticky-user viewport does not restore to the transcript end", () => {
  // Sticky positioning changes how the user card paints, not these scroll
  // metrics. Model a pinned card with a viewport still 60px above the end.
  const saved = captureTranscriptScrollPosition(
    { scrollTop: 1_340, scrollHeight: 1_500, clientHeight: 100 },
    false,
    100,
  );

  assert.equal(saved.stuck, true);
  assert.equal(saved.atEnd, false);
  // Streaming while this tab is hidden must not reinterpret the pinned
  // viewport as a request to jump to the new tail.
  assert.equal(transcriptScrollRestoreTop(saved, 1_800), 1_340);
});

test("true tail and explicit jump intent still follow content that grows while hidden", () => {
  const atTail = captureTranscriptScrollPosition(
    { scrollTop: 900, scrollHeight: 1_000, clientHeight: 100 },
    false,
    100,
  );
  const jumping = captureTranscriptScrollPosition(
    { scrollTop: 500, scrollHeight: 1_000, clientHeight: 100 },
    true,
    100,
  );

  assert.equal(transcriptScrollRestoreTop(atTail, 1_250), 1_250);
  assert.equal(transcriptScrollRestoreTop(jumping, 1_250), 1_250);
});

test("an older scrolled position remains anchored when content grows while hidden", () => {
  const saved = captureTranscriptScrollPosition(
    { scrollTop: 300, scrollHeight: 1_000, clientHeight: 100 },
    false,
    100,
  );

  assert.equal(saved.stuck, false);
  assert.equal(saved.atEnd, false);
  assert.equal(transcriptScrollRestoreTop(saved, 1_400), 300);
});

test("programmatic and restore scroll events never overwrite a saved position", () => {
  assert.equal(shouldPersistTranscriptScroll(false, false), false);
  assert.equal(shouldPersistTranscriptScroll(true, false), false);
  assert.equal(shouldPersistTranscriptScroll(true, true), false);
  assert.equal(shouldPersistTranscriptScroll(false, true), true);
});

test("only scroll-navigation keys establish transcript scroll intent", () => {
  for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]) {
    assert.equal(transcriptScrollKeySignalsIntent(key), true, key);
  }
  for (const key of ["Enter", "Escape", "Tab", "a"]) {
    assert.equal(transcriptScrollKeySignalsIntent(key), false, key);
  }
});

test("a content click does not authorize WebKit focus scrolling", () => {
  assert.equal(transcriptPointerDownSignalsScrollIntent("mouse", 500, 1_000, 0), false);
  assert.equal(transcriptPointerDownSignalsScrollIntent("mouse", 995, 1_000, 0), true);
  assert.equal(transcriptPointerDownSignalsScrollIntent("touch", 500, 1_000, 0), true);
});

test("restore waits for both elapsed time and stable frames, with a bounded fallback", () => {
  assert.equal(transcriptRestoreHasSettled(119, 20, 120, 400, 2), false);
  assert.equal(transcriptRestoreHasSettled(120, 1, 120, 400, 2), false);
  assert.equal(transcriptRestoreHasSettled(120, 2, 120, 400, 2), true);
  assert.equal(transcriptRestoreHasSettled(400, 0, 120, 400, 2), true);
});

test("message navigation starts relative to the viewport and stops at either end", () => {
  const positions = [10, 200, 600];
  assert.equal(transcriptUserMessageIndex(positions, 300, -1, -1), 1);
  assert.equal(transcriptUserMessageIndex(positions, 300, -1, 1), 2);
  assert.equal(transcriptUserMessageIndex(positions, 200, -1, -1), 0);
  assert.equal(transcriptUserMessageIndex(positions, 200, -1, 1), 2);
  assert.equal(transcriptUserMessageIndex(positions, 0, -1, -1), 0);
  assert.equal(transcriptUserMessageIndex(positions, 900, -1, 1), 2);
  assert.equal(transcriptUserMessageIndex([], 0, -1, 1), -1);
});

test("message cursor moves both ways even when the bottom clamps scroll position", () => {
  const positions = [10, 200, 600, 650];
  assert.equal(transcriptUserMessageIndex(positions, 400, 2, 1), 3);
  assert.equal(transcriptUserMessageIndex(positions, 400, 3, -1), 2);
  assert.equal(transcriptUserMessageIndex(positions, 400, 3, 1), 3);
  assert.equal(transcriptUserMessageIndex(positions, 10, 0, -1), 0);
  assert.equal(transcriptUserMessageIndex([10], 0, 0, 1), 0);
});


test("user gestures and explicit jumps supersede pending restore frames", () => {
  const restoring = transitionViewport("following", { type: "restore" });
  assert.equal(transitionViewport(restoring, {type:"scroll", nearEnd:true, user:false}), "restoring");
  const reading = transitionViewport(restoring, {type:"gesture"});
  assert.equal(transitionViewport(reading, {type:"settled", nearEnd:true}), "reading");
  assert.equal(followsLatest(reading), false);
  const jumping = transitionViewport(restoring, {type:"jump"});
  assert.equal(transitionViewport(jumping, {type:"settled", nearEnd:false}), "jumping");
  assert.equal(transitionViewport(jumping, {type:"scroll", nearEnd:false, user:false}), "jumping");
  assert.equal(transitionViewport(jumping, {type:"scroll", nearEnd:false, user:true}), "reading");
  assert.equal(transitionViewport(jumping, {type:"scroll", nearEnd:true, user:false}), "following");
});
