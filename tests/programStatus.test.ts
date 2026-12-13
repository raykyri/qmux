import assert from "node:assert/strict";
import test from "node:test";
import {
  programActivity,
  programStatusDetail,
  programStatusPill,
  tabProgramStatus,
  updateProgramStatus,
} from "../src/lib/programStatus";
import type { ProgramStatusRecord } from "../src/types";

test("idle has no terminal badge but remains available in pane details", () => {
  const idle = { id: "", state: "idle" } as const;
  assert.equal(programStatusPill(idle), null);
  assert.equal(programStatusDetail(idle), "Idle");
});

test("dismissing permission hides the tab indicator until the root report changes", () => {
  const request: ProgramStatusRecord = { id: "", state: "blocked", kind: "permission", msg: "Read" };
  assert.equal(programStatusPill(request), "Awaiting permission");
  const dismissed = { records: [request], dismissed: request };
  const refreshed = updateProgramStatus(dismissed, [{ ...request }, { id: "child", state: "done" }]);
  assert.equal(programStatusPill(tabProgramStatus(refreshed)!), null);
  assert.equal(programActivity(tabProgramStatus(refreshed)!), "idle");
  assert.equal(programStatusDetail(refreshed.records[0]), "Awaiting permission · Read");

  const next = updateProgramStatus(refreshed, [{ ...request, msg: "Write" }]);
  assert.equal(programStatusPill(tabProgramStatus(next)!), "Awaiting permission");
  const working = updateProgramStatus(refreshed, [{ id: "", state: "working", progress: 50 }]);
  assert.equal(programStatusPill(tabProgramStatus(working)!), "Working 50%");
  const cleared = updateProgramStatus(refreshed, [{ id: "child", state: "done" }]);
  assert.equal(tabProgramStatus(cleared), undefined);
  assert.equal(tabProgramStatus(updateProgramStatus(cleared, [request])), request);
});
