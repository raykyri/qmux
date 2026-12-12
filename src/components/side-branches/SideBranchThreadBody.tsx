import { GitBranch, KeyRound, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SideBranchStreamState } from "../../hooks/useSideBranches";
import { setSideBranchGeminiKey } from "../../lib/api";
import {
  deriveFallbackBranchTitle,
  type GeminiConfigStatus,
  type SideBranch,
  type SideBranchToolTrace,
} from "../../lib/sideBranches";
import TranscriptMarkdown from "../TranscriptMarkdown";
import { Input, Textarea } from "../ui";
import SideBranchErrorCard from "./SideBranchErrorCard";

interface SideBranchThreadBodyProps {
  branch: SideBranch;
  childBranchesByMessageKey: ReadonlyMap<string, SideBranch[]>;
  streamingBranchIds?: ReadonlySet<string>;
  streamState: SideBranchStreamState | null;
  geminiStatus: GeminiConfigStatus | null;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
  onSend: (prompt: string) => void;
  onRetry: (messageId: string) => void;
  onCancel: () => void;
  onForkFromMessage: (
    messageKey: string,
    messageIndex: number,
    triggerEl: HTMLElement,
  ) => void;
  onOpenChildBranch: (branchId: string) => void;
  onOpenSettings: () => void;
  autoFocusComposer?: boolean;
}

function formatToolsSummary(tools: readonly SideBranchToolTrace[]): string {
  const totalMs = tools.reduce((sum, t) => sum + t.durationMs, 0);
  const label = tools.length === 1 ? "Read-only tool (1)" : `Read-only tools (${tools.length})`;
  return totalMs > 0 ? `${label} ${totalMs}ms` : label;
}

export default function SideBranchThreadBody({
  branch,
  childBranchesByMessageKey,
  streamingBranchIds,
  streamState,
  geminiStatus,
  onGeminiStatusChange,
  onSend,
  onRetry,
  onCancel,
  onForkFromMessage,
  onOpenChildBranch,
  onOpenSettings,
  autoFocusComposer = false,
}: SideBranchThreadBodyProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useState("");
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const [reconnectKey, setReconnectKey] = useState("");
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState(false);

  const isStreaming = Boolean(streamState);
  const isConfigured = geminiStatus === null || geminiStatus.configured;

  useEffect(() => {
    stickToBottomRef.current = true;
    if (autoFocusComposer && isConfigured) {
      requestAnimationFrame(() => composerRef.current?.focus());
    }
  }, [autoFocusComposer, branch.id, isConfigured]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [branch.messages.length, streamState?.text, streamState?.activeToolSummary]);

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed || isStreaming) return;
    setDraft("");
    onSend(trimmed);
  };

  const handleSaveReconnectKey = async () => {
    const trimmed = reconnectKey.trim();
    if (trimmed.length < 12) {
      setReconnectError("Enter a valid Gemini API key.");
      return;
    }
    setSavingKey(true);
    setReconnectError(null);
    try {
      const next = await setSideBranchGeminiKey(trimmed);
      onGeminiStatusChange(next);
      setReconnectKey("");
      setReconnectOpen(false);
    } catch (err) {
      setReconnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingKey(false);
    }
  };

  return (
    <>
      <div
        className="sb-thread-body"
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          stickToBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 72;
        }}
      >
        {branch.anchorQuote ? (
          <div className="sb-thread-quote">“{branch.anchorQuote}”</div>
        ) : null}

        {branch.messages.map((msg, idx) => {
          const live = streamState && streamState.messageId === msg.id ? streamState : null;
          const displayText = live ? live.text : msg.text;
          const tools =
            live && (live.toolCalls?.length ?? 0) > 0
              ? live.toolCalls
              : (msg.toolCalls ?? []);
          const nestedChildren = childBranchesByMessageKey.get(msg.id) ?? [];

          return (
            <div
              key={msg.id}
              className={`sb-msg ${msg.role === "user" ? "is-user" : "is-assistant"}`}
            >
              <button
                type="button"
                className="sb-msg-fork-btn"
                title="Branch from this message"
                aria-label="Branch from this message"
                onClick={(event) => {
                  event.stopPropagation();
                  onForkFromMessage(msg.id, idx, event.currentTarget);
                }}
              >
                <GitBranch size={12} aria-hidden="true" />
              </button>

              {msg.role === "user" ? (
                <div className="sb-msg-user-text">{displayText}</div>
              ) : (
                <>
                  {tools.length > 0 ? (
                    <details className="sb-tools-disclosure">
                      <summary>{formatToolsSummary(tools)}</summary>
                      <div className="sb-tools-list">
                        {tools.map((tool) => (
                          <div
                            key={tool.id}
                            className={`sb-tool-row${tool.isError ? " is-error" : ""}`}
                          >
                            <span className="sb-tool-summary">{tool.summary}</span>
                            <span className="sb-tool-ms">{tool.durationMs}ms</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  ) : null}

                  {live?.activeToolSummary ? (
                    <div className="sb-streaming-tool" aria-live="polite">
                      <span className="sb-stream-dot" aria-hidden="true" />
                      <span>{live.activeToolSummary}…</span>
                    </div>
                  ) : null}

                  {displayText ? (
                    <div className="sb-msg-markdown">
                      <TranscriptMarkdown text={displayText} imageBehavior="transcript" />
                    </div>
                  ) : live ? (
                    <div className="sb-streaming-placeholder" aria-live="polite">
                      <span className="sb-stream-dot" aria-hidden="true" />
                      <span>Thinking…</span>
                    </div>
                  ) : null}

                  {msg.error ? (
                    <SideBranchErrorCard
                      error={msg.error}
                      geminiStatus={geminiStatus}
                      onRetry={() => onRetry(msg.id)}
                      onOpenSettings={onOpenSettings}
                      onGeminiStatusChange={onGeminiStatusChange}
                    />
                  ) : null}
                </>
              )}

              {nestedChildren.length > 0 ? (
                <div className="sb-nested-badges">
                  {nestedChildren.map((child, childIdx) => {
                    const childTitle =
                      child.title.trim() || deriveFallbackBranchTitle(childIdx);
                    const childStreaming = streamingBranchIds?.has(child.id) ?? false;
                    return (
                      <button
                        key={child.id}
                        type="button"
                        className="sb-pill-badge is-inline"
                        onClick={() => onOpenChildBranch(child.id)}
                      >
                        <GitBranch size={11} aria-hidden="true" />
                        <span className="sb-pill-title">{childTitle}</span>
                        {child.messages.length > 2 ? (
                          <span className="sb-pill-count">{child.messages.length}</span>
                        ) : null}
                        {childStreaming ? (
                          <span className="sb-pill-dot" aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {!isConfigured ? (
        <div className={`sb-reconnect-bar${reconnectOpen ? " is-expanded" : ""}`}>
          {reconnectOpen ? (
            <>
              <div className="sb-key-row">
                <Input
                  type="password"
                  className="sb-plain-input sb-key-input"
                  placeholder="Paste Gemini API key"
                  value={reconnectKey}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  onChange={(event) => {
                    setReconnectKey(event.currentTarget.value);
                    if (reconnectError) setReconnectError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSaveReconnectKey();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setReconnectOpen(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className="sb-btn sb-btn-primary"
                  disabled={savingKey || reconnectKey.trim().length === 0}
                  onClick={() => void handleSaveReconnectKey()}
                >
                  {savingKey ? "Saving…" : "Save"}
                </button>
                <button
                  type="button"
                  className="sb-btn sb-btn-quiet"
                  onClick={() => setReconnectOpen(false)}
                >
                  Cancel
                </button>
              </div>
              {reconnectError ? (
                <div className="sb-inline-validation">{reconnectError}</div>
              ) : null}
            </>
          ) : (
            <>
              <div className="sb-reconnect-copy">
                <KeyRound size={13} aria-hidden="true" />
                <span>Gemini API key removed</span>
              </div>
              <div className="sb-reconnect-actions">
                <button
                  type="button"
                  className="sb-btn sb-btn-secondary"
                  onClick={() => setReconnectOpen(true)}
                >
                  Add key
                </button>
                <button
                  type="button"
                  className="sb-btn sb-btn-quiet"
                  onClick={onOpenSettings}
                >
                  Settings
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="sb-composer">
          <Textarea
            ref={composerRef}
            className="sb-plain-input sb-composer-input"
            rows={2}
            placeholder="Ask a follow-up…"
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                handleSend();
              }
            }}
          />
          <div className="sb-composer-bar">
            {isStreaming ? (
              <button
                type="button"
                className="sb-btn sb-btn-secondary"
                onClick={onCancel}
              >
                <Square size={11} aria-hidden="true" />
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="sb-btn sb-btn-secondary"
                disabled={draft.trim().length === 0}
                onClick={handleSend}
              >
                Send ⌘↵
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
