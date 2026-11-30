import { ExternalLink, KeyRound } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openExternalUrl, setSideBranchGeminiKey } from "../../lib/api";
import { turnPaneRectFrom } from "../../lib/appHelpers";
import {
  GEMINI_AI_STUDIO_KEY_URL,
  type GeminiConfigStatus,
} from "../../lib/sideBranches";
import { Button, Input, Popover, useAnchoredPopover } from "../ui";

interface SideBranchQuickAskProps {
  open: boolean;
  triggerEl: HTMLElement | null;
  quote?: string | null;
  geminiStatus: GeminiConfigStatus | null;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
  onSubmit: (prompt: string) => void;
  onClose: (restoreFocus?: boolean) => void;
}

const QUICK_ASK_PREFERRED_WIDTH = 360;

export default function SideBranchQuickAsk({
  open,
  triggerEl,
  quote,
  geminiStatus,
  onGeminiStatusChange,
  onSubmit,
  onClose,
}: SideBranchQuickAskProps) {
  const triggerRef = useRef<HTMLElement | null>(null);
  triggerRef.current = triggerEl;
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const keyInputRef = useRef<HTMLInputElement | null>(null);

  const [prompt, setPrompt] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [keyError, setKeyError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState(false);

  const isConfigured = Boolean(geminiStatus?.configured);

  const popoverStyle = useAnchoredPopover({
    open: open && Boolean(triggerEl),
    onClose: () => onClose(false),
    triggerRef,
    popoverRef,
    preferredWidth: QUICK_ASK_PREFERRED_WIDTH,
    paneRect: turnPaneRectFrom,
    align: "end",
    prefer: "below",
    closeOnTab: false,
  });

  useEffect(() => {
    if (!open) {
      setPrompt("");
      setKeyDraft("");
      setKeyError(null);
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (isConfigured) {
        promptInputRef.current?.focus();
      } else {
        keyInputRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [isConfigured, open]);

  useLayoutEffect(() => {
    if (open && isConfigured) {
      promptInputRef.current?.focus();
    }
  }, [isConfigured, open]);

  if (!open || !triggerEl) return null;

  const handleSaveKey = async () => {
    if (savingKey) return;
    const trimmed = keyDraft.trim();
    if (trimmed.length < 12) {
      setKeyError("Enter a valid Gemini API key.");
      return;
    }
    setSavingKey(true);
    setKeyError(null);
    try {
      const next = await setSideBranchGeminiKey(trimmed);
      onGeminiStatusChange(next);
      setKeyDraft("");
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  const handleSubmitPrompt = () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
  };

  return createPortal(
    <Popover
      ref={popoverRef}
      className="sb-quick-ask"
      role="dialog"
      data-native-web-keyboard
      aria-label={isConfigured ? "Start a side branch" : "Connect Gemini API key"}
      style={popoverStyle ?? { left: -9999, top: -9999 }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose(true);
        }
      }}
    >
      {!isConfigured ? (
        <div className="sb-qa-setup">
          <div className="sb-qa-head">
            <span className="sb-qa-icon" aria-hidden="true">
              <KeyRound size={14} />
            </span>
            <div className="sb-qa-copy">
              <div className="sb-qa-title">Connect Gemini for side branches</div>
              <div className="sb-qa-sub">
                Saved in macOS keychain.{" "}
                <Button
                  variant="link"
                  className="sb-link-btn"
                  onClick={() => void openExternalUrl(GEMINI_AI_STUDIO_KEY_URL)}
                >
                  Get API key
                  <ExternalLink size={11} aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
          <div className="sb-key-row">
            <Input
              ref={keyInputRef}
              type="password"
              className="sb-plain-input sb-key-input"
              placeholder="Paste Gemini API key"
              aria-label="Gemini API key"
              aria-invalid={Boolean(keyError)}
              disabled={savingKey}
              value={keyDraft}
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
                }
              }}
            />
            <Button
              tone="primary"
              size="sm"
              className="sb-qa-submit"
              disabled={savingKey || keyDraft.trim().length === 0}
              onClick={() => void handleSaveKey()}
            >
              {savingKey ? "Saving…" : "Save & continue"}
            </Button>
          </div>
          {keyError ? <div className="sb-inline-validation">{keyError}</div> : null}
        </div>
      ) : (
        <div className="sb-qa-form">
          {quote ? (
            <div className="sb-qa-quote" title={quote}>
              “{quote}”
            </div>
          ) : null}
          <div className="sb-qa-input-row">
            <Input
              ref={promptInputRef}
              type="text"
              className="sb-plain-input sb-qa-input"
              placeholder="Ask on a new side branch…"
              value={prompt}
              onChange={(event) => setPrompt(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  handleSubmitPrompt();
                }
              }}
            />
            <Button
              tone="primary"
              size="sm"
              className="sb-qa-submit"
              disabled={prompt.trim().length === 0}
              onClick={handleSubmitPrompt}
            >
              Branch
            </Button>
          </div>
        </div>
      )}
    </Popover>,
    document.body,
  );
}
