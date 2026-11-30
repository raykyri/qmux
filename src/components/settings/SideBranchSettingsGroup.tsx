import { Eye, EyeOff } from "lucide-react";
import { useEffect, useState } from "react";
import {
  DEFAULT_SIDE_BRANCH_MODEL,
  type GeminiConfigStatus,
  type GeminiTestResult,
} from "../../lib/sideBranches";
import {
  setSideBranchGeminiKey,
  setSideBranchGeminiModel,
  testSideBranchGeminiConnection,
} from "../../lib/api";
import { Input, SettingsGroup, SettingsRow, classNames } from "../ui";

interface SideBranchSettingsGroupProps {
  status: GeminiConfigStatus | null;
  onStatusChange: (status: GeminiConfigStatus) => void;
}

export default function SideBranchSettingsGroup({
  status,
  onStatusChange,
}: SideBranchSettingsGroupProps) {
  const [replacingKey, setReplacingKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [keyVisible, setKeyVisible] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  const [modelDraft, setModelDraft] = useState(status?.model ?? DEFAULT_SIDE_BRANCH_MODEL);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GeminiTestResult | null>(null);

  useEffect(() => {
    if (status?.model) {
      setModelDraft(status.model);
    }
  }, [status?.model]);

  const source = status?.source ?? "none";
  const envVarLabel = status?.envVarName || "GEMINI_API_KEY";
  const hasAuthError = Boolean(status?.lastAuthError);
  const effectiveModel = status?.model || DEFAULT_SIDE_BRANCH_MODEL;

  const statusPill =
    hasAuthError ? (
      <span className="sb-settings-status-pill is-danger">Key rejected</span>
    ) : source === "keychain" ? (
      <span className="sb-settings-status-pill is-ok">Connected (Keychain)</span>
    ) : source === "env" ? (
      <span className="sb-settings-status-pill is-ok">{`Connected (${envVarLabel})`}</span>
    ) : (
      <span className="sb-settings-status-pill is-neutral">Not configured</span>
    );

  const handleSaveKey = async () => {
    const trimmed = keyDraft.trim();
    if (trimmed.length < 12) {
      setKeyError("Enter a valid Gemini API key.");
      return;
    }
    setSavingKey(true);
    setKeyError(null);
    setTestResult(null);
    try {
      const next = await setSideBranchGeminiKey(trimmed);
      onStatusChange(next);
      setKeyDraft("");
      setReplacingKey(false);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const handleRemoveKey = async () => {
    setSavingKey(true);
    setKeyError(null);
    setTestResult(null);
    try {
      const next = await setSideBranchGeminiKey("");
      onStatusChange(next);
      setKeyDraft("");
      setReplacingKey(false);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const handleCommitModel = async () => {
    const trimmed = modelDraft.trim() || DEFAULT_SIDE_BRANCH_MODEL;
    setModelDraft(trimmed);
    setModelError(null);
    if (trimmed === effectiveModel) return;
    try {
      const next = await setSideBranchGeminiModel(trimmed);
      onStatusChange(next);
      setTestResult(null);
    } catch (err) {
      setModelError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setModelError(null);
    let latestStatus = status;
    try {
      const trimmedModel = modelDraft.trim();
      if (trimmedModel && trimmedModel !== effectiveModel) {
        latestStatus = await setSideBranchGeminiModel(trimmedModel);
        onStatusChange(latestStatus);
      }
      const res = await testSideBranchGeminiConnection();
      setTestResult(res);
      if (res.ok && latestStatus?.lastAuthError) {
        onStatusChange({ ...latestStatus, lastAuthError: null });
      } else if (!res.ok && res.error?.kind === "authRejected" && latestStatus) {
        onStatusChange({ ...latestStatus, lastAuthError: res.error.message });
      }
    } catch (err) {
      setTestResult({
        ok: false,
        model: latestStatus?.model || effectiveModel,
        latencyMs: 0,
        error: {
          kind: "networkError",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingsGroup title="Side branches">
      <SettingsRow
        label="Gemini API key"
        labelFor="settings-gemini-side-branch-key"
        searchText="gemini side branch api key keychain token"
        status={statusPill}
        hint={
          keyError ? (
            <span className="sb-settings-test-message is-error">{keyError}</span>
          ) : (
            "Defaults to gemini-4-neon. Saved in macOS keychain."
          )
        }
      >
        {source === "none" || replacingKey ? (
          <div className="sb-settings-key-editor">
            <div className="settings-secret-input">
              <Input
                id="settings-gemini-side-branch-key"
                className="settings-input sb-plain-input"
                type={keyVisible ? "text" : "password"}
                value={keyDraft}
                placeholder="Paste Gemini API key"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setKeyDraft(event.currentTarget.value);
                  if (keyError) setKeyError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleSaveKey();
                  } else if (event.key === "Escape" && replacingKey) {
                    event.preventDefault();
                    setReplacingKey(false);
                    setKeyDraft("");
                    setKeyError(null);
                  }
                }}
              />
              <button
                type="button"
                className="control-button settings-secret-toggle"
                aria-label={keyVisible ? "Hide Gemini key" : "Show Gemini key"}
                aria-pressed={keyVisible}
                onClick={() => setKeyVisible((v) => !v)}
              >
                {keyVisible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
              </button>
            </div>
            <button
              type="button"
              className="control-button settings-test-button"
              disabled={savingKey || keyDraft.trim().length === 0}
              onClick={() => void handleSaveKey()}
            >
              {savingKey ? "Saving…" : "Save"}
            </button>
            {replacingKey ? (
              <button
                type="button"
                className="control-button settings-test-button"
                disabled={savingKey}
                onClick={() => {
                  setReplacingKey(false);
                  setKeyDraft("");
                  setKeyError(null);
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
        ) : source === "env" ? (
          <div className="sb-settings-saved-key">
            <span className="sb-settings-env-note">{`Using ${envVarLabel}`}</span>
            <button
              type="button"
              className="control-button settings-test-button"
              onClick={() => {
                setReplacingKey(true);
                setKeyDraft("");
                setKeyError(null);
              }}
            >
              Override in keychain
            </button>
          </div>
        ) : (
          <div className="sb-settings-saved-key">
            <span
              className={classNames(
                "sb-settings-masked-key",
                hasAuthError && "is-rejected",
              )}
            >
              {status?.maskedHint ?? "Saved in keychain"}
            </span>
            <button
              type="button"
              className="control-button settings-test-button"
              disabled={savingKey}
              onClick={() => {
                setReplacingKey(true);
                setKeyDraft("");
                setKeyError(null);
              }}
            >
              Replace
            </button>
            <button
              type="button"
              className="control-button settings-test-button sb-settings-danger-button"
              disabled={savingKey}
              onClick={() => void handleRemoveKey()}
            >
              Remove
            </button>
          </div>
        )}
      </SettingsRow>

      <SettingsRow
        label="Model"
        labelFor="settings-gemini-side-branch-model"
        searchText="gemini 4 neon side branch model llm"
        hint={
          modelError ? (
            <span className="sb-settings-test-message is-error">{modelError}</span>
          ) : (
            "Defaults to gemini-4-neon (paid Gemini API tier)."
          )
        }
      >
        <Input
          id="settings-gemini-side-branch-model"
          className="settings-input sb-plain-input"
          type="text"
          value={modelDraft}
          placeholder={DEFAULT_SIDE_BRANCH_MODEL}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setModelDraft(event.currentTarget.value)}
          onBlur={() => void handleCommitModel()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void handleCommitModel();
            }
          }}
        />
      </SettingsRow>

      <SettingsRow
        label="Test connection"
        hintId="settings-gemini-test-message"
        hint={
          testResult ? (
            <span
              className={classNames(
                "sb-settings-test-message",
                testResult.ok ? "is-ok" : "is-error",
              )}
            >
              {testResult.ok
                ? `Connected to ${testResult.model} (${testResult.latencyMs}ms).`
                : testResult.error?.message || "Connection failed."}
            </span>
          ) : (
            `Checks your Gemini API key against ${effectiveModel}.`
          )
        }
      >
        <button
          type="button"
          className="control-button settings-test-button"
          disabled={testing || source === "none"}
          aria-describedby="settings-gemini-test-message"
          onClick={() => void handleTestConnection()}
        >
          {testing ? "Testing…" : "Test connection"}
        </button>
      </SettingsRow>
    </SettingsGroup>
  );
}
