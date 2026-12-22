import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  GitBranch,
  History,
  LoaderCircle,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { listConversationHistory } from "../lib/api";
import { Button, DialogRoot, Dialog, Input, Textarea, useListbox } from "./ui";
import { directoryHistoryAdapterLabel } from "../lib/directoryHistory";
import { ADAPTER_ICON_BY_ID, adapterIconClassName } from "../lib/adapterIcons";
import { formatRelativeTime } from "../lib/transcriptSessions";
import type {
  ConversationHistoryEntry,
  ConversationHistoryLaunchMode,
} from "../types";

interface ConversationHistoryDialogProps {
  open: boolean;
  launching: boolean;
  covered?: boolean;
  onClose: () => void;
  onFocusPane: (paneId: string) => void;
  onLaunch: (
    entry: ConversationHistoryEntry,
    mode: ConversationHistoryLaunchMode,
    prompt: string,
  ) => Promise<void | false>;
}

type AdapterFilter = "all" | "claude" | "codex" | "fx" | "grok" | "antigravity";

function HistoryAgentMark({ adapter, size }: { adapter: string; size: number }) {
  const src = ADAPTER_ICON_BY_ID[adapter];
  if (!src) {
    return <Bot size={size} aria-hidden="true" />;
  }
  return (
    <img
      className={["history-agent-icon", adapterIconClassName(adapter)].filter(Boolean).join(" ")}
      src={src}
      alt=""
      width={size}
      height={size}
      aria-hidden="true"
    />
  );
}

export default function ConversationHistoryDialog({
  open,
  launching,
  covered,
  onClose,
  onFocusPane,
  onLaunch,
}: ConversationHistoryDialogProps) {
  const [entries, setEntries] = useState<ConversationHistoryEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [adapter, setAdapter] = useState<AdapterFilter>("all");
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());

  const requestSequence = useRef(0);

  const refresh = async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    try {
      const next = await listConversationHistory();
      if (sequence !== requestSequence.current) return;
      setEntries(next);
      setSelectedId((current) =>
        current && next.some((entry) => entry.id === current) ? current : (next[0]?.id ?? null),
      );
    } catch (err) {
      if (sequence === requestSequence.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setPrompt("");
    void refresh();
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => {
      requestSequence.current += 1;
      cancelAnimationFrame(frame);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return entries.filter((entry) => {
      if (adapter !== "all" && entry.adapter !== adapter) return false;
      if (!needle) return true;
      return [entry.title, entry.preview, entry.cwd, entry.sessionId, entry.model]
        .filter(Boolean)
        .some((value) => value!.toLocaleLowerCase().includes(needle));
    });
  }, [adapter, entries, query]);

  useEffect(() => {
    if (selectedId && filtered.some((entry) => entry.id === selectedId)) return;
    setSelectedId(filtered[0]?.id ?? null);
  }, [filtered, selectedId]);

  const selected = entries.find((entry) => entry.id === selectedId) ?? null;

  const launchEntry = async (
    entry: ConversationHistoryEntry,
    mode: ConversationHistoryLaunchMode,
    initialPrompt: string,
  ) => {
    if (launching || (!entry.cwdExists && mode === "resume")) return;
    setError(null);
    try {
      const trigger = document.activeElement;
      if (await onLaunch(entry, mode, initialPrompt.trim()) === false) {
        if (trigger instanceof HTMLElement) requestAnimationFrame(() => trigger.focus());
        return;
      }
      setPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const launch = (mode: ConversationHistoryLaunchMode) => {
    if (!selected) return Promise.resolve();
    return launchEntry(selected, mode, prompt);
  };

  const activateEntry = (entry: ConversationHistoryEntry) => {
    if (entry.active && entry.paneId) {
      onFocusPane(entry.paneId);
      return Promise.resolve();
    }
    return launchEntry(entry, "resume", "");
  };

  const listbox = useListbox({
    options: filtered.map((entry) => ({ value: entry.id, label: entry.title })),
    value: selectedId ?? "",
    open,
    onOpenChange: (next) => { if (!next && !launching) onClose(); },
    onChange: setSelectedId,
  });
  useEffect(() => {
    const entry = filtered[listbox.activeIndex];
    if (entry && rowRefs.current.get(entry.id)?.parentElement?.contains(document.activeElement)) {
      setSelectedId(entry.id);
      rowRefs.current.get(entry.id)?.focus();
    }
  }, [filtered, listbox.activeIndex]);

  return (
    <DialogRoot inert={covered} open={open} className="history-backdrop" onDismiss={onClose} dismissDisabled={launching}>
      <Dialog className="history-dialog" aria-labelledby="conversation-history-title">
        <header className="history-header">
          <h2 id="conversation-history-title">
            <History size={18} aria-hidden="true" /> Conversation history
          </h2>
          <Button variant="unstyled"
            type="button"
            className="icon-button history-close"
            aria-label="Close conversation history"
            disabled={launching}
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </Button>
        </header>

        <div className="history-toolbar">
          <label className="history-search">
            <Search size={14} aria-hidden="true" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder="Search title, project, session, or model"
              aria-label="Search conversation history"
            />
          </label>
          <div className="history-filters" role="group" aria-label="Agent filter">
            {(["all", "claude", "codex", "fx", "grok", "antigravity"] as const).map((value) => (
              <Button variant="unstyled"
                key={value}
                type="button"
                className={adapter === value ? "is-selected" : ""}
                aria-pressed={adapter === value}
                onClick={() => setAdapter(value)}
              >
                {value === "all" ? "All" : directoryHistoryAdapterLabel(value)}
              </Button>
            ))}
          </div>
          <Button variant="unstyled"
            type="button"
            className="icon-button history-refresh"
            title="Refresh conversation history"
            aria-label="Refresh conversation history"
            disabled={loading || launching}
            onClick={() => void refresh()}
          >
            <RefreshCw size={14} className={loading ? "is-spinning" : ""} aria-hidden="true" />
          </Button>
        </div>

        <div className="history-body">
          <div
            className="history-list"
            role="listbox"
            aria-label="Past conversations"
            onKeyDown={(event) => {
              if (event.key === "Enter" && selected) {
                event.preventDefault();
                void activateEntry(selected);
              } else if (event.key !== "Tab") {
                listbox.handleKeyDown(event);
              }
            }}
          >
            {loading && entries.length === 0 ? (
              <div className="history-empty"><LoaderCircle className="is-spinning" /> Scanning…</div>
            ) : filtered.length === 0 ? (
              <div className="history-empty">
                <History size={22} aria-hidden="true" />
                <strong>No conversations found</strong>
                <span>{query ? "Try another search." : "Start an agent session first."}</span>
              </div>
            ) : (
              filtered.map((entry) => (
                <Button variant="unstyled"
                  key={entry.id}
                  type="button"
                  role="option"
                  ref={(node) => {
                    if (node) rowRefs.current.set(entry.id, node);
                    else rowRefs.current.delete(entry.id);
                  }}
                  tabIndex={entry.id === selectedId ? 0 : -1}
                  aria-selected={entry.id === selectedId}
                  className={`history-row${entry.id === selectedId ? " is-selected" : ""}`}
                  onClick={() => { setSelectedId(entry.id); listbox.setActiveIndex(filtered.indexOf(entry)); }}
                  onDoubleClick={() => void activateEntry(entry)}
                >
                  <span className={`history-agent history-agent--${entry.adapter}`}>
                    <HistoryAgentMark adapter={entry.adapter} size={14} />
                  </span>
                  <span className="history-row-copy">
                    <span className="history-row-title">{entry.title}</span>
                    <span className="history-row-meta">
                      {entry.active ? <em>Open</em> : null}
                      <span>{formatRelativeTime(entry.lastActiveAt)}</span>
                      <span>{entry.cwd}</span>
                    </span>
                  </span>
                </Button>
              ))
            )}
          </div>

          <aside className="history-detail">
            {selected ? (
              <>
                <div className="history-detail-heading">
                  <span className={`history-agent history-agent--${selected.adapter}`}>
                    <HistoryAgentMark adapter={selected.adapter} size={16} />
                  </span>
                  <div>
                    <strong>{selected.title}</strong>
                    <span>{directoryHistoryAdapterLabel(selected.adapter)}</span>
                  </div>
                </div>
                {selected.preview && selected.preview !== selected.title ? (
                  <p className="history-preview">{selected.preview}</p>
                ) : null}
                <dl className="history-facts">
                  <div><dt>Project</dt><dd title={selected.cwd}>{selected.cwd}</dd></div>
                  <div><dt>Session</dt><dd title={selected.sessionId}>{selected.sessionId}</dd></div>
                  {selected.model ? <div><dt>Model</dt><dd>{selected.model}</dd></div> : null}
                  <div><dt>Activity</dt><dd>{formatRelativeTime(selected.lastActiveAt)}</dd></div>
                </dl>
                {!selected.cwdExists ? (
                  <div className="history-warning" role="status">
                    <AlertTriangle size={14} aria-hidden="true" />
                    The original working directory is missing. Restore it before resuming.
                  </div>
                ) : null}
                <label className="history-prompt">
                  <span>Optional first message</span>
                  <Textarea
                    value={prompt}
                    onChange={(event) => setPrompt(event.currentTarget.value)}
                    placeholder="Continue with a new instruction…"
                    disabled={launching}
                  />
                </label>
                <div className="history-actions">
                  {selected.active && selected.paneId ? (
                    <Button variant="unstyled"
                      className="control-button"
                      type="button"
                      onClick={() => onFocusPane(selected.paneId!)}
                    >
                      Open tab
                    </Button>
                  ) : (
                    <Button variant="unstyled"
                      className="control-button"
                      type="button"
                      disabled={!selected.cwdExists || launching}
                      onClick={() => void launch("resume")}
                    >
                      {launching ? <LoaderCircle className="is-spinning" size={14} /> : null}
                      Resume
                    </Button>
                  )}
                  <Button variant="unstyled"
                    className="control-button"
                    type="button"
                    disabled={launching || selected.adapter === "antigravity"}
                    onClick={() => void launch("fork")}
                  >
                    <GitBranch size={14} aria-hidden="true" /> Fork
                  </Button>
                  <Button variant="unstyled"
                    className="control-button"
                    type="button"
                    disabled={launching || selected.adapter === "antigravity"}
                    onClick={() => void launch("forkWorktree")}
                  >
                    <GitBranch size={14} aria-hidden="true" /> Fork in worktree
                  </Button>
                </div>
              </>
            ) : (
              <div className="history-empty">Select a conversation.</div>
            )}
          </aside>
        </div>
        {error ? <div className="history-error" role="alert">{error}</div> : null}
      </Dialog>
    </DialogRoot>
  );
}
