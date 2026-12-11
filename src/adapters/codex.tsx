import { adapterDefaults } from "./catalog";
import { LauncherSelect } from "../components/LauncherSelect";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";

export const CODEX_ADAPTER_ID = "codex";

const CODEX_SANDBOX_OPTIONS: LauncherSelectOption[] = [
  { value: "workspace-write", label: "Workspace access" },
  { value: "read-only", label: "Read-only access" },
  { value: "danger-full-access", label: "System access" },
];

const CODEX_AUTO_REVIEW_APPROVAL = "auto-review";
const CODEX_AUTO_REVIEWER = "auto_review";

// Mirrors CODEX_REASONING_EFFORT_LEVELS in src-tauri/src/adapters/codex.rs:
// the union across supported models. GPT-5.6 (Sol, Terra, Luna) accepts the
// full range; GPT-5.4 tops out at extra high, and the CLI rejects levels the
// selected model does not support.
export const CODEX_REASONING_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default reasoning" },
  { value: "low", label: "Low reasoning", dividerBefore: true },
  { value: "medium", label: "Medium reasoning" },
  { value: "high", label: "High reasoning" },
  { value: "xhigh", label: "Extra high reasoning" },
  { value: "max", label: "Max reasoning" },
  { value: "ultra", label: "Ultra reasoning" },
];

const CODEX_APPROVAL_OPTIONS: LauncherSelectOption[] = [
  { value: CODEX_AUTO_REVIEW_APPROVAL, label: "Auto approvals" },
  { value: "", label: "Default approvals", dividerBefore: true },
  { value: "untrusted", label: "Ask for untrusted commands" },
  { value: "on-request", label: "Allow approval requests" },
  { value: "never", label: "Block approval requests" },
];

const GPT_5_4_REASONING_OPTIONS = CODEX_REASONING_OPTIONS.filter((option) =>
  ["", "low", "medium", "high", "xhigh"].includes(option.value),
);

export const codexUiAdapter = {
  ...adapterDefaults(CODEX_ADAPTER_ID),
  LauncherOptions: CodexLauncherOptions,
  researchEfforts: (model) =>
    model === "gpt-5.4" ? GPT_5_4_REASONING_OPTIONS : CODEX_REASONING_OPTIONS,
} satisfies AgentUiAdapter;

function CodexLauncherOptions(props: LauncherOptionsProps) {
  return (
    <>
      <LauncherOption
        {...props}
        name="sandbox"
        label="Sandbox access"
        options={CODEX_SANDBOX_OPTIONS}
        fallback="workspace-write"
      />
      <LauncherSelect
        ariaLabel="Approval policy"
        value={codexApprovalSelection(props.value)}
        options={CODEX_APPROVAL_OPTIONS}
        onChange={(next) => setApprovalOption(props.value, props.onChange, next)}
      />
      <LauncherOption
        {...props}
        name="reasoningEffort"
        label="Reasoning level"
        options={CODEX_REASONING_OPTIONS}
      />
    </>
  );
}

function codexApprovalSelection(value: Record<string, unknown>): string {
  if (value.approvalsReviewer === CODEX_AUTO_REVIEWER) {
    return CODEX_AUTO_REVIEW_APPROVAL;
  }
  const approvalPolicy = value.approvalPolicy;
  return approvalPolicy === "untrusted" ||
    approvalPolicy === "on-request" ||
    approvalPolicy === "never"
    ? approvalPolicy
    : "";
}

function setApprovalOption(
  value: Record<string, unknown>,
  onChange: (next: Record<string, unknown>) => void,
  nextValue: string,
) {
  const next = { ...value };
  delete next.approvalPolicy;
  delete next.approvalsReviewer;

  if (nextValue === CODEX_AUTO_REVIEW_APPROVAL) {
    next.approvalsReviewer = CODEX_AUTO_REVIEWER;
  } else if (nextValue) {
    next.approvalPolicy = nextValue;
  }

  onChange(next);
}
