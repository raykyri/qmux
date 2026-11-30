import { AlertCircle, Clock, ExternalLink, RefreshCw, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";
import {
  openExternalUrl,
  setSideBranchGeminiKey,
  setSideBranchGeminiModel,
} from "../../lib/api";
import {
  DEFAULT_SIDE_BRANCH_MODEL,
  GEMINI_AI_STUDIO_BILLING_URL,
  type GeminiConfigStatus,
  type SideBranchError,
} from "../../lib/sideBranches";
import { Input, classNames } from "../ui";

interface SideBranchErrorCardProps {
  error: SideBranchError;
  geminiStatus?: GeminiConfigStatus | null;
  onRetry: () => void;
  onOpenSettings: () => void;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
}

export default function SideBranchErrorCard({
  error,
  geminiStatus = null,
  onRetry,
  onOpenSettings,
  onGeminiStatusChange,
}: SideBranchErrorCardProps) {
  const [editingKey, setEditingKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [keyValidation, setKeyValidation] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [countdown, setCountdown] = useState<number>(error.retryAfterSec ?? 0);

  useEffect(() => {
    setCountdown(error.retryAfterSec ?? 0);
  }, [error.retryAfterSec]);

  useEffect(() => {
    if (error.kind !== "rateLimited" || countdown <= 0) return;
    const timer = window.setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdown, error.kind]);

  const modelName = error.model || DEFAULT_SIDE_BRANCH_MODEL;

  const handleSaveKeyAndRetry = async () => {
    const trimmed = keyDraft.trim();
    if (trimmed.length < 12) {
      setKeyValidation("Enter a valid Gemini API key.");
      return;
    }
    setBusy(true);
    setKeyValidation(null);
    try {
      const next = await setSideBranchGeminiKey(trimmed);
      onGeminiStatusChange(next);
      setEditingKey(false);
      setKeyDraft("");
      onRetry();
    } catch (err) {
      setKeyValidation(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetModelAndRetry = async () => {
    setBusy(true);
    try {
      const next = await setSideBranchGeminiModel(DEFAULT_SIDE_BRANCH_MODEL);
      onGeminiStatusChange(next);
      onRetry();
    } finally {
      setBusy(false);
    }
  };

  const toneClass =
    error.kind === "authRejected" || error.kind === "modelNotFound"
      ? "is-danger"
      : error.kind === "paidTierRequired" || error.kind === "rateLimited"
        ? "is-warn"
        : "is-muted";

  const icon =
    error.kind === "rateLimited" ? (
      <Clock size={14} aria-hidden="true" />
    ) : error.kind === "streamInterrupted" || error.kind === "networkError" ? (
      <WifiOff size={14} aria-hidden="true" />
    ) : (
      <AlertCircle size={14} aria-hidden="true" />
    );

  let title = "Couldn’t complete side-branch request";
  let description = error.message;

  if (error.kind === "authRejected") {
    title = "Gemini API key was rejected";
    description =
      geminiStatus?.source === "env"
        ? `Your ${geminiStatus.envVarName || "GEMINI_API_KEY"} environment key may have been revoked or restricted.`
        : "Your saved macOS keychain key may have been revoked or restricted.";
  } else if (error.kind === "paidTierRequired") {
    title = `${modelName} requires a paid Gemini API key`;
    description = `Your API key authenticated, but billing isn’t enabled for ${modelName} in Google AI Studio.`;
  } else if (error.kind === "rateLimited") {
    title = "Gemini rate limit reached (429)";
    description =
      countdown > 0
        ? `Too many requests or quota exceeded. Retry ready in ${countdown}s.`
        : "Too many requests or quota exceeded.";
  } else if (error.kind === "modelNotFound") {
    title = `Model ${modelName} wasn’t found (404)`;
    description = "The configured model isn’t available on the Gemini API for this key.";
  } else if (error.kind === "streamInterrupted") {
    title = "Stream interrupted before completion";
    description = "The partial reply above was kept.";
  } else if (error.kind === "networkError") {
    title = "Couldn’t reach Gemini API";
    description = error.message || "Check your connection and try again.";
  } else if (error.kind === "unconfigured") {
    title = "Gemini API key not configured";
    description = "Defaults to gemini-4-neon. Saved in macOS keychain.";
  }

  return (
    <div className={classNames("sb-error-card", toneClass)} role="alert">
      <div className="sb-error-head">
        {icon}
        <span className="sb-error-title">{title}</span>
      </div>
      <div className="sb-error-desc">{description}</div>

      {editingKey ? (
        <div className="sb-error-inline-edit">
          <div className="sb-key-row">
            <Input
              type="password"
              className="sb-plain-input sb-key-input"
              placeholder="Paste replacement Gemini API key"
              value={keyDraft}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              onChange={(event) => {
                setKeyDraft(event.currentTarget.value);
                if (keyValidation) setKeyValidation(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleSaveKeyAndRetry();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setEditingKey(false);
                }
              }}
            />
            <button
              type="button"
              className="sb-btn sb-btn-primary"
              disabled={busy}
              onClick={() => void handleSaveKeyAndRetry()}
            >
              {busy ? "Saving…" : "Save & retry"}
            </button>
          </div>
          {keyValidation ? <div className="sb-inline-validation">{keyValidation}</div> : null}
        </div>
      ) : null}

      <div className="sb-error-actions">
        {error.kind === "authRejected" || error.kind === "unconfigured" ? (
          <>
            {editingKey ? (
              <button
                type="button"
                className="sb-btn sb-btn-quiet"
                onClick={() => setEditingKey(false)}
              >
                Cancel
              </button>
            ) : (
              <button
                type="button"
                className="sb-btn sb-btn-primary"
                onClick={() => setEditingKey(true)}
              >
                {error.kind === "unconfigured" ? "Add key" : "Update key"}
              </button>
            )}
            <button type="button" className="sb-btn sb-btn-quiet" onClick={onOpenSettings}>
              Open Settings
            </button>
          </>
        ) : error.kind === "paidTierRequired" ? (
          <>
            <button
              type="button"
              className="sb-btn sb-btn-primary"
              onClick={() => void openExternalUrl(GEMINI_AI_STUDIO_BILLING_URL)}
            >
              Enable billing
              <ExternalLink size={12} aria-hidden="true" />
            </button>
            <button type="button" className="sb-btn sb-btn-secondary" onClick={onOpenSettings}>
              Switch model in Settings
            </button>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={onRetry}>
              Retry
            </button>
          </>
        ) : error.kind === "modelNotFound" ? (
          <>
            <button
              type="button"
              className="sb-btn sb-btn-primary"
              disabled={busy}
              onClick={() => void handleResetModelAndRetry()}
            >
              Reset to gemini-4-neon &amp; retry
            </button>
            <button type="button" className="sb-btn sb-btn-quiet" onClick={onOpenSettings}>
              Open Settings
            </button>
          </>
        ) : (
          <>
            <button type="button" className="sb-btn sb-btn-secondary" onClick={onRetry}>
              <RefreshCw size={12} aria-hidden="true" />
              Retry
            </button>
            {error.kind === "rateLimited" ? (
              <button type="button" className="sb-btn sb-btn-quiet" onClick={onOpenSettings}>
                Settings
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
