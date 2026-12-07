export interface ProgramResumeSnapshot {
  records: { owner: { pid: number }; adapter?: string | null }[];
  notices?: { pid: number; reason: string }[];
  lastDecision?: string | null;
}

const descriptions: Record<string, string> = {
  selected: "Selected for restore",
  resumed: "Resumed",
  cleared: "Withdrawn by the program",
  invalid_report: "Invalid resume report",
  policy_refused: "Command did not match a trusted resume rule",
  directory_unavailable: "Resume directory unavailable",
  no_eligible_record: "No eligible program to restore",
  owner_unavailable: "Program owner unavailable",
  untrusted_ancestor: "Program owner could not be verified",
  ambiguous_foreground: "Multiple jobs could be in the foreground",
  cache_unavailable: "Saved resume record unavailable",
  helper_declined: "Restore helper could not validate the command",
  exec_failed: "Program failed to start",
  adapter_fallback_refused: "Adapter fallback disabled for this session",
  shell_integration_unavailable: "Login shell does not support automatic restore",
};

export function resumeDecisionLabel(reason: string): string {
  return descriptions[reason] ?? "Resume unavailable";
}
