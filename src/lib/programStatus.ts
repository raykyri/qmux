import type { AgentInfo, ProgramStatusRecord } from "../types";

export function programActivity(record: ProgramStatusRecord): AgentInfo["status"] {
  switch (record.state) {
    case "working": return "running";
    case "blocked": return record.kind === "permission" ? "awaitingPermission" : "awaitingInput";
    case "error": return "failed";
    default: return record.state;
  }
}

export function programStatusLabel(record: ProgramStatusRecord): string {
  switch (record.state) {
    case "blocked":
      if (record.kind === "auth") return "Sign-in required";
      if (record.kind === "permission") return "Awaiting permission";
      return "Awaiting input";
    case "working": return record.progress == null ? "Working" : `Working ${record.progress}%`;
    case "done": return "Done";
    case "idle": return "Idle";
    case "error": return "Failed";
  }
}

export function programStatusDetail(record: ProgramStatusRecord): string {
  return [programStatusLabel(record), record.title, record.msg]
    .filter(Boolean).join(" · ").replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "");
}

export interface PaneProgramStatus {
  records: ProgramStatusRecord[];
  dismissed?: ProgramStatusRecord;
}

export function updateProgramStatus(
  previous: PaneProgramStatus | undefined,
  records: ProgramStatusRecord[],
): PaneProgramStatus {
  // A child update refreshes the entire pane. Keep dismissal only while
  // the root report is unchanged.
  const dismissed = previous?.dismissed;
  const root = records.find((record) => !record.id);
  if (dismissed && root && JSON.stringify(dismissed) === JSON.stringify(root)) {
    return { records, dismissed: root };
  }
  return { records };
}

export function tabProgramStatus(pane?: PaneProgramStatus): ProgramStatusRecord | undefined {
  // Keep the root authoritative so a stale agent status cannot show through.
  return pane?.dismissed ? { id: "", state: "idle" } : pane?.records.find((record) => !record.id);
}

export function programStatusPill(record: ProgramStatusRecord): string | null {
  return record.state === "idle" ? null : programStatusLabel(record);
}
