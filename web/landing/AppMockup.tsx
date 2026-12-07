// A full-fidelity replica of the qmux desktop window, built from the same class
// names, tokens, and geometry the app itself uses (src/styles/*). It replaces the
// screenshot in the hero: real text at the app's real type ramp, reflowing with
// the page and restyling with the app instead of going stale like a PNG.
//
// What is rendered here is the *finished* state, and it is inert: every control
// is a <span>/<div>, so with no JavaScript the replica adds no tab stops and is
// exposed to assistive tech as one labelled image.
//
// site/mockup.js progressively enhances it — replaying the session, wiring the
// composer's queue, and expanding sidebar groups — by rewriting exactly the parts
// it makes real. Two contracts it relies on:
//   * `data-step` marks the replay timeline. The terminal and the transcript
//     share one step sequence, so a command streams in as the agent turn that
//     ran it appears.
//   * `data-mock-features` lists the enhancements to run; drop a name and that
//     feature stays off while the rest keep working.
import { Menu, Mic, ThumbsUp, ThumbsDown, Share2, ListFilter, VolumeX, Pause, Maximize } from "lucide-react";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BookMarkedIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  CopyIcon,
  EllipsisIcon,
  EllipsisVerticalIcon,
  ExpandIcon,
  Maximize2Icon,
  HistoryIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  LoaderCircleIcon,
  MessageSquareTextIcon,
  MinusIcon,
  Minimize2Icon,
  MoonIcon,
  BellIcon,
  PanelBottomCloseIcon,
  PanelBottomOpenIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PaperclipIcon,
  PencilIcon,
  PictureInPicture2Icon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SearchIcon,
  SettingsIcon,
  SquareCenterlineDashedVerticalIcon,
  SquareTerminalIcon,
  SunIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
  TweetLikeIcon,
  TweetReplyIcon,
  VerifiedBadgeIcon,
} from "./icons";
import {
  ARTIFACTS,
  ARTIFACT_COUNT,
  BROWSER_URL,
  COMPOSER_PLACEHOLDER,
  DEFAULT_SESSION_ID,
  FEED_VIEW_ID,
  JOURNAL_COMPOSER_PLACEHOLDER,
  JOURNAL_VIEW_ID,
  MOCK_GROUPS,
  MOCK_JOURNAL_ENTRIES,
  MOCK_NOTIFICATIONS,
  MOCK_RESEARCH_ARCHIVED,
  MOCK_RESEARCH_DOCS,
  MOCK_RESEARCH_FEED_ORDER,
  MOCK_RESEARCH_STARRED,
  MOCK_SESSIONS,
  MOCK_TAB_DETAILS,
  RESEARCH_COMPOSER_PLACEHOLDER,
  SAVED_PROMPTS,
  SESSION_LABEL,
  SESSION_LABELS,
  type MockGroup,
  type MockJournalEntry,
  type MockPane,
  type MockResearchBlock,
  type MockResearchDoc,
  type MockSession,
  type MockTweetRun,
  type TerminalLine,
} from "./mockupData";
import { transcriptDisclosureLabel } from "../../src/lib/transcriptDisclosures";
import { AgentMark } from "./agentIcons";

const MOCKUP_LABEL =
  "The qmux desktop window: a unified top bar with the Terminal and Agents switcher, " +
  "a sidebar of open-source projects and their agents on the left, a live Codex terminal in " +
  "the middle, and the agent's rendered transcript with a turn queue on the right.";

const RESEARCH_MOCKUP_LABEL =
  "The qmux desktop window in agents mode: a unified top bar with the Terminal and Agents " +
  "pill and folder switcher, a stream of research questions with two-line answer previews, " +
  "and a right rail with filters and pinned questions.";

// The blocking replay bootstrap activates these hints before the mockup's body
// is parsed. Without that bootstrap they are inert data attributes, so a failed
// or disabled enhancement still leaves the complete static replica visible.
const DEFAULT_REPLAY_START_STEP = Math.min(
  ...MOCK_SESSIONS[DEFAULT_SESSION_ID].terminalBlocks.map((block) => block.step),
);

function replayPending(stageReplay: boolean, sessionId: string, step: number) {
  return stageReplay && sessionId === DEFAULT_SESSION_ID && step > DEFAULT_REPLAY_START_STEP
    ? ""
    : undefined;
}

function TrafficLights() {
  return (
    <span className="mock-traffic-lights">
      <span className="mock-traffic-light is-close" />
      <span className="mock-traffic-light is-minimize" />
      <span className="mock-traffic-light is-zoom" />
    </span>
  );
}

function PaneTab({ pane }: { pane: MockPane }) {
  return (
    <div
      className={`pane-tab-row${pane.selected ? " is-selected" : ""}`}
      data-mock-session-tab={pane.sessionId}
      data-mock-session-label={SESSION_LABELS[pane.sessionId]}
      data-mock-session-status={pane.status}
    >
      <span className="control-button pane-tab">
        <span className={`pane-tab-dot status-${pane.status}`} />
        <span className="pane-tab-content">
          <span className="pane-tab-title">{pane.title}</span>
          {pane.gitmeta ? (
            <span className="pane-tab-gitmeta">
              {pane.gitmeta.location ? (
                <span className="pane-tab-gitmeta-location">{pane.gitmeta.location}</span>
              ) : null}
              {pane.gitmeta.location ? " · " : null}
              <span className="pane-tab-gitmeta-branch">{pane.gitmeta.branch}</span>
            </span>
          ) : null}
        </span>
        <span className="pane-tab-meta">
          {pane.badge ? (
            <small className="pane-tab-status" data-mock-restored-badge={pane.badge === "Restored" ? "" : undefined}>{pane.badge}</small>
          ) : null}
          <small className="pane-tab-status" data-mock-browser-badge title="Browser open" aria-label="Browser open" hidden>
            <PictureInPicture2Icon size={14} />
          </small>
        </span>
      </span>
    </div>
  );
}

// Every group renders its panes; a collapsed group just hides the list, so the
// enhancement script can expand one by toggling a class.
function PaneGroup({ group }: { group: MockGroup }) {
  return (
    <section
      className={`pane-group has-panes${group.collapsed ? " is-collapsed" : " is-active-group"}`}
      data-mock-group={group.name}
    >
      <div
        className="pane-group-header"
        title={
          group.remote
            ? `${group.name} on ${group.remote.label} (${group.remote.host})`
            : group.name
        }
      >
        <span className="pane-group-heading">
          <span className="pane-group-title">
            {group.remote ? (
              <GlobeIcon className="lucide pane-group-folder pane-group-remote-icon" size={13} />
            ) : (
              <FolderIcon className="lucide pane-group-folder" size={13} />
            )}
            <span className="pane-group-name">
              {group.remote ? `${group.name}@${group.remote.label}` : group.name}
            </span>
            <span className="pane-group-count">{group.panes.length}</span>
            {group.statuses?.length ? (
              <span className="pane-group-status-icons">
                {group.statuses.map((status, index) => (
                  <span key={index} className={`pane-tab-dot status-${status}`} />
                ))}
              </span>
            ) : null}
          </span>
        </span>
        <span className="pane-group-aux">
          <span className="control-button pane-group-collapse-button">
            <ChevronsUpDownIcon className="lucide mock-icon-expand" size={14} />
            <ChevronsDownUpIcon className="lucide mock-icon-collapse" size={14} />
          </span>
          <span className="control-button pane-group-menu-button">
            <EllipsisIcon size={14} />
          </span>
        </span>
      </div>
      <div className="pane-list-body">
        {group.panes.map((pane, index) => (
          <PaneTab key={index} pane={pane} />
        ))}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ research
//
// Agents mode puts the feed and each page on one spine: a centered 640px
// column with a 240px rail. The feed's rail holds filters and pins; a page's
// rail holds follow-ups.
export type SidebarMode = "terminal" | "research";

function researchFeedQuestion(doc: MockResearchDoc): string {
  if (doc.kind === "document" || doc.kind === "conversation") {
    return doc.title;
  }
  return doc.question ?? doc.title;
}

// Agent mark and model name, leading the meta line under every answer in the
// feed and on pages.
function ResearchModelLabel({ doc }: { doc: MockResearchDoc }) {
  return (
    <span className="research-model-label">
      {doc.kind === "document" ? (
        <FileTextIcon className="lucide research-model-kind-icon" size={13} />
      ) : doc.adapter ? (
        <AgentMark id={doc.adapter} size={13} className="research-model-icon" />
      ) : null}
      <span>{doc.model}</span>
    </span>
  );
}

function ResearchFeedView({ visible }: { visible: boolean }) {
  const pinnedSet = new Set(MOCK_RESEARCH_STARRED);
  const activeIds = MOCK_RESEARCH_FEED_ORDER;
  const pinnedIds = MOCK_RESEARCH_STARRED.filter((id) => activeIds.includes(id));
  const unreadCount = activeIds.filter((id) => MOCK_RESEARCH_DOCS[id]?.unseen).length;
  const documentCount = activeIds.filter((id) => MOCK_RESEARCH_DOCS[id]?.kind === "document").length;
  const archivedCount = MOCK_RESEARCH_ARCHIVED.length;

  const feedIds = [...activeIds, ...MOCK_RESEARCH_ARCHIVED];

  return (
    <div
      className="research-feed-scroll"
      data-mock-research-feed
      hidden={!visible}
    >
      <div className="research-feed-column">
        <div className="research-feed-composer-wrap">
          <div className="command-launcher new-research-launcher" data-mock-feed-composer>
            <div className="new-research-composer">
              <div className="command-launcher-input mock-feed-composer-input" data-mock-feed-composer-input>
                What would you like to investigate?
              </div>
              <div className="command-launcher-overlay">
                <div className="command-launcher-overlay-group">
                  <span className="launcher-select-trigger">
                    <span>Opus</span>
                    <ChevronDownIcon size={12} />
                  </span>
                </div>
                <div className="command-launcher-controls">
                  <span className="launcher-select-trigger">
                    <span>Claude</span>
                    <ChevronDownIcon size={12} />
                  </span>
                  <span
                    className="control-button command-launcher-send new-research-send"
                    data-mock-feed-composer-submit
                  >
                    <span>Start</span>
                    <span className="shortcut-hint">⌘↵</span>
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <aside className="research-feed-rail" aria-label="Agents filters">
          <div className="research-feed-toolbar">
            <div className="research-feed-filters" role="tablist" aria-label="Filter agents" data-mock-research-filters>
              {(
                [
                  ["all", "All", activeIds.length],
                  ["pinned", "Pinned", pinnedIds.length],
                  ["unread", "Unread", unreadCount],
                  ["documents", "Documents", documentCount],
                  ["archived", "Archived", archivedCount],
                ] as const
              ).map(([filterId, label, count]) => (
                <span
                  key={filterId}
                  className={`research-feed-filter-pill${filterId === "all" ? " is-active" : ""}`}
                  data-mock-research-filter={filterId}
                >
                  <span>{label}</span>
                  <span className="research-feed-filter-count" data-mock-filter-count={filterId}>
                    {count}
                  </span>
                </span>
              ))}
            </div>
            <span
              className="research-feed-filter-pill"
              data-mock-research-open={JOURNAL_VIEW_ID}
              data-mock-research-title="Recent Activity"
              data-mock-research-thread=""
            >
              <span>Activity</span>
            </span>
          </div>
          <section
            className="research-feed-pins"
            aria-label="Pinned"
            data-mock-research-pins
            hidden={pinnedIds.length === 0}
          >
            <h2 className="research-feed-rail-heading">Pinned</h2>
            <ul data-mock-research-pin-list>
              {pinnedIds.map((id) => (
                <li key={id}>
                  <span
                    className="research-feed-pin"
                    data-mock-research-open={id}
                    data-mock-research-pin-entry={id}
                  >
                    {MOCK_RESEARCH_DOCS[id].title}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </aside>

        <div className="research-feed-stream">
          <div className="research-feed-list" data-mock-research-list>
            {feedIds.map((id) => {
              const doc = MOCK_RESEARCH_DOCS[id];
              const isPinned = pinnedSet.has(id);
              const isArchived = MOCK_RESEARCH_ARCHIVED.includes(id);
              const question = researchFeedQuestion(doc);
              return (
                <article
                  key={id}
                  className={`research-feed-item${isArchived ? " is-archived" : ""}`}
                  data-mock-research-item={id}
                  data-mock-research-open={id}
                  data-mock-research-title={doc.title}
                  data-mock-research-thread={doc.thread ?? ""}
                  data-mock-research-kind={doc.kind}
                  data-mock-research-pinned={isPinned ? "true" : "false"}
                  data-mock-research-unread={doc.unseen ? "true" : "false"}
                  data-mock-research-archived={isArchived ? "true" : "false"}
                  data-mock-research-search-text={`${question} ${doc.title} ${doc.preview} ${doc.model} ${doc.workspace}`.toLowerCase()}
                  hidden={isArchived}
                >
                  <span className="research-feed-item-status">
                    {!isArchived && doc.running ? (
                      <span
                        className="research-inline-spinner"
                        role="status"
                        aria-label="Running"
                      >
                        <LoaderCircleIcon size={12} />
                      </span>
                    ) : null}
                    {!isArchived && doc.unseen ? (
                      <span
                        className="research-feed-status-dot is-unseen"
                        role="img"
                        title="Unread"
                        aria-label="Unread"
                      />
                    ) : null}
                  </span>
                  <div className="research-feed-item-actions">
                    <span
                      className="icon-button research-feed-action-btn"
                      data-mock-research-menu-trigger={id}
                      title="More options"
                      aria-label="More options"
                    >
                      <EllipsisIcon size={13} />
                    </span>
                  </div>

                  <div className="research-feed-question-row">
                    <h2 className="research-feed-question">{question}</h2>
                  </div>

                  <p className="research-feed-preview">{doc.preview}</p>

                  <div className="research-feed-item-meta">
                    <ResearchModelLabel doc={doc} />
                    <span className="research-feed-workspace-tag">{doc.workspace}</span>
                    <span className="research-feed-time">{doc.time}</span>
                  </div>
                </article>
              );
            })}
          </div>
          <div className="research-feed-empty" data-mock-research-empty hidden>
            No matching questions
          </div>
        </div>
      </div>
    </div>
  );
}

// The answer column. Saved highlights and the passage a targeted follow-up was
// asked about are painted with the Custom Highlight API in the app, which needs
// live ranges; the replica marks the runs in the markup and paints them with
// the same two gold washes.
function ResearchAnswer({ blocks }: { blocks: MockResearchBlock[] }) {
  return (
    <div className="research-response-content-root">
      <div className="research-response-item role-assistant">
        <div className="research-response-message">
          <div className="turn-markdown">
            {blocks.map((block, blockIndex) =>
              block.type === "list" ? (
                <ul key={blockIndex}>
                  {block.items.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p key={blockIndex}>
                  {block.runs.map((item, runIndex) =>
                    item.code ? (
                      <code key={runIndex}>{item.text}</code>
                    ) : item.mark ? (
                      <span key={runIndex} className={`mock-research-mark is-${item.mark}`}>
                        {item.text}
                      </span>
                    ) : (
                      <span key={runIndex}>{item.text}</span>
                    ),
                  )}
                </p>
              ),
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ResearchFollowupCard({
  card,
}: {
  card: NonNullable<MockResearchDoc["followups"]>[number];
}) {
  return (
    <span
      className={`control-button research-followup-card${
        card.anchorTop === undefined ? "" : " is-anchored"
      }${card.unread ? " has-unread" : ""}`}
      style={card.anchorTop === undefined ? undefined : { top: card.anchorTop }}
    >
      {card.unread ? <span className="research-followup-unread" /> : null}
      <strong>{card.prompt}</strong>
      {card.preview ? <span className="research-followup-preview">{card.preview}</span> : null}
      {card.status ? (
        <small className={`is-${card.status}`}>
          {card.status === "running" ? (
            <LoaderCircleIcon className="lucide research-followup-status-spinner" size={11} />
          ) : null}
          {card.status === "running" ? "Running" : "Queued"}
        </small>
      ) : null}
    </span>
  );
}

function ResearchDocumentView({ id, selected }: { id: string; selected: boolean }) {
  const doc = MOCK_RESEARCH_DOCS[id];
  const followups = doc.followups ?? [];
  return (
    <article className="research-document-scroll" data-mock-research-doc={id} hidden={!selected}>
      <div className="research-document-content">
        <div className="research-thread-segment is-selected">
          {doc.question ? (
            <div className="research-prompt is-title">
              {doc.quote ? (
                <blockquote className="research-prompt-quote">{doc.quote}</blockquote>
              ) : null}
              <div className="turn-markdown">
                <p>{doc.question}</p>
              </div>
            </div>
          ) : null}
          <div className="research-response-grid">
            <section className="research-response" aria-label="Agents response">
              <ResearchAnswer blocks={doc.answer} />
              <footer className="research-answer-meta">
                <ResearchModelLabel doc={doc} />
                <span className="research-answer-folder">{doc.workspace}</span>
                <span>{doc.time}</span>
                {doc.words ? <span>{doc.words}</span> : null}
                {doc.duration ? <span>{doc.duration}</span> : null}
                {doc.running ? null : (
                  <span
                    className="control-button research-answer-copy"
                    title={
                      doc.kind === "conversation"
                        ? "Copy conversation as Markdown"
                        : "Copy answer as Markdown"
                    }
                    aria-label={
                      doc.kind === "conversation"
                        ? "Copy conversation as Markdown"
                        : "Copy answer as Markdown"
                    }
                  >
                    <CopyIcon size={14} />
                  </span>
                )}
                <span className="control-button research-answer-menu-trigger">
                  <EllipsisIcon size={15} />
                </span>
                {/* A run still streaming carries its own terminal and cancel
                    controls on the segment, where the app puts them. */}
                {doc.running ? (
                  <span className="research-segment-actions">
                    <span className="control-button research-segment-action">Open terminal</span>
                    <span className="control-button research-segment-action">Cancel</span>
                  </span>
                ) : null}
              </footer>
            </section>
            <aside className="research-followups" aria-label="Follow-ups">
              <div className="research-followup-cards">
                {followups
                  .filter((card) => card.anchorTop === undefined)
                  .map((card) => (
                    <ResearchFollowupCard key={card.prompt} card={card} />
                  ))}
              </div>
              {followups
                .filter((card) => card.anchorTop !== undefined)
                .map((card) => (
                  <ResearchFollowupCard key={card.prompt} card={card} />
                ))}
            </aside>
          </div>
        </div>
        <div className="research-response-grid research-thread-composer-row">
          <div className="research-thread-composer-cell">
            <div className="research-followup-composer is-thread">
              <div className="mock-textarea">{RESEARCH_COMPOSER_PLACEHOLDER}</div>
              <div className="research-followup-footer">
                <div className="native-input-submit-actions">
                  {/* Thread vs. branch is a property of the submission, so it
                      rides Send as a split control rather than a tab strip
                      above the field. */}
                  <span className="research-followup-send-group">
                    <span className="control-button research-followup-send">
                      <span>Send</span>
                      <span className="shortcut-hint">⌘↵</span>
                    </span>
                    <span className="control-button research-followup-mode-trigger">
                      <ChevronDownIcon size={13} />
                    </span>
                  </span>
                </div>
              </div>
            </div>
          </div>
          <div aria-hidden="true" />
        </div>
      </div>
    </article>
  );
}

// The tweet card is the entry's whole content — an X-embed look with no wrapper
// chrome of its own, so the feed reads as tweets rather than tweets framed
// inside content items. Its author's avatar is the initial disc the app falls
// back to, which keeps the page loading nothing from anyone else's servers.
function TweetText({ runs, className }: { runs: MockTweetRun[]; className: string }) {
  return (
    <p className={className}>
      {runs.map((run, index) => (
        <span key={index} className={run.link ? "journal-tweet-link" : undefined}>
          {run.text}
        </span>
      ))}
    </p>
  );
}

function TweetAvatar({ name, size }: { name: string; size: number }) {
  return (
    <span
      className="journal-tweet-avatar journal-tweet-avatar-fallback"
      style={{ width: size, height: size }}
    >
      {[...name][0]}
    </span>
  );
}

function JournalEntryBody({ entry }: { entry: MockJournalEntry }) {
  if (entry.kind === "note") {
    return <p className="journal-note-text">{entry.text}</p>;
  }
  if (entry.kind === "link") {
    return <span className="journal-link-url">{entry.url}</span>;
  }
  const { tweet } = entry;
  return (
    // A timeline post, not an embed: the avatar takes its own column and the
    // header is one line — name, badge, handle, age.
    <article className="journal-tweet" aria-label={`Tweet by @${tweet.handle}`}>
      <span className="journal-tweet-avatar-link">
        <TweetAvatar name={tweet.name} size={40} />
      </span>
      <div className="journal-tweet-main">
        <div className="journal-tweet-head">
          <span className="journal-tweet-who">
            <span className="journal-tweet-author">{tweet.name}</span>
            {tweet.verified ? <VerifiedBadgeIcon /> : null}
            <span className="journal-tweet-handle">@{tweet.handle}</span>
          </span>
          <span className="journal-tweet-age">{tweet.age}</span>
        </div>
        <TweetText runs={tweet.runs} className="journal-tweet-text" />
        {tweet.media ? (
          <div className="journal-tweet-media">
            <span className="journal-tweet-media-item">
              <img
                src={tweet.media.src}
                alt={tweet.media.alt}
                width={tweet.media.width}
                height={tweet.media.height}
                loading="lazy"
                decoding="async"
              />
            </span>
          </div>
        ) : null}
        {tweet.quoted ? (
          <div className="journal-tweet-quote">
            <div className="journal-tweet-quote-head">
              <TweetAvatar name={tweet.quoted.name} size={18} />
              <span className="journal-tweet-author">{tweet.quoted.name}</span>
              {tweet.quoted.verified ? <VerifiedBadgeIcon /> : null}
              <span className="journal-tweet-handle">@{tweet.quoted.handle}</span>
            </div>
            <TweetText runs={tweet.quoted.runs} className="journal-tweet-text is-quote" />
          </div>
        ) : null}
        <div className="journal-tweet-stats">
          <span className="journal-tweet-stat">
            <TweetReplyIcon />
            {tweet.replies}
          </span>
          <span className="journal-tweet-stat">
            <TweetLikeIcon />
            {tweet.likes}
          </span>
        </div>
      </div>
    </article>
  );
}

function JournalView({ selected }: { selected: boolean }) {
  const feed = [...MOCK_JOURNAL_ENTRIES].reverse();
  return (
    <article
      className="research-document-scroll journal-scroll"
      data-mock-research-doc={JOURNAL_VIEW_ID}
      hidden={!selected}
    >
      <div className="journal-column">
        <div className="journal-composer">
          <div className="mock-textarea journal-composer-input" data-mock-journal-input>
            {JOURNAL_COMPOSER_PLACEHOLDER}
          </div>
        </div>
        {/* The undo bar only exists after a removal, so it ships closed and the
            journal enhancement raises it when an entry is deleted. */}
        <div className="journal-undo" role="status" data-mock-journal-undo hidden>
          <span className="journal-undo-label" data-mock-journal-undo-label>
            Entry removed
          </span>
          <span className="control-button journal-undo-restore" data-mock-journal-undo-restore>
            <Undo2Icon size={12} />
            <span>Undo</span>
            <kbd className="context-menu-shortcut is-keycap">⌘Z</kbd>
          </span>
          <span className="control-button journal-undo-dismiss" data-mock-journal-undo-dismiss>
            <XIcon size={12} />
          </span>
        </div>
        <div className="journal-feed" role="feed" aria-label="Recent activity">
          <h2 className="recent-activity-day-label">Today</h2>
          <div className="recent-activity-unit" data-mock-recent-activity>
            <div className="activity-metadata">
              <span className="activity-metadata-summary">You asked Claude Opus</span>
              <time>2 hr ago</time>
            </div>
            <article className="recent-query-card">
              <span className="recent-query-open">
                How does libghostty reflow scrollback when a pane is resized?
              </span>
              <span className="recent-query-actions" aria-label="Query actions">
                <span className="recent-query-action" title="Copy query" aria-label="Copy query">
                  <CopyIcon size={12} />
                </span>
                <span
                  className="recent-query-action"
                  data-mock-research-open="scrollback-reflow"
                  title="Open agents"
                  aria-label="Open agents"
                >
                  <ExternalLinkIcon size={12} />
                </span>
              </span>
            </article>
          </div>
          <h2 className="recent-activity-day-label">Aug 24</h2>
          {feed.map((entry) => (
            <div className="recent-activity-unit" key={entry.id}>
              <div className="activity-metadata">
                <span className="activity-metadata-summary">
                  You saved {entry.kind === "note" ? "Note" : entry.kind === "link" ? "Link" : "Post"}
                </span>
                <time>
                  {entry.kind === "note" ? "8 hr ago" : entry.kind === "link" ? "6 hr ago" : "5 hr ago"}
                </time>
              </div>
              <article
                className={`journal-entry is-${entry.kind}`}
                data-mock-journal-entry={entry.id}
              >
                <JournalEntryBody entry={entry} />
                <span
                  className="control-button journal-entry-menu-trigger"
                  data-mock-journal-menu-trigger
                >
                  <EllipsisIcon size={13} />
                </span>
              </article>
            </div>
          ))}
        </div>
      </div>
    </article>
  );
}

function ResearchStage({
  initialView = FEED_VIEW_ID,
}: {
  initialView?: string;
}) {
  const isFeed = initialView === FEED_VIEW_ID;
  return (
    <div className="research-workspace">
      <ResearchFeedView visible={isFeed} />
      <main className="research-document" data-mock-research-reader hidden={isFeed}>
        {Object.keys(MOCK_RESEARCH_DOCS).map((id) => (
          <ResearchDocumentView key={id} id={id} selected={!isFeed && id === initialView} />
        ))}
        <JournalView selected={initialView === JOURNAL_VIEW_ID} />
      </main>
    </div>
  );
}

// Feed item menus, shipped closed at the window's root so the script positions
// them against the replica.
function ResearchRowMenu({ id }: { id: string }) {
  const doc = MOCK_RESEARCH_DOCS[id];
  const archived = MOCK_RESEARCH_ARCHIVED.includes(id);
  const pinned = MOCK_RESEARCH_STARRED.includes(id);
  return (
    <div
      className="popover-surface popover-surface--context pane-context-menu research-sidebar-menu"
      role="menu"
      aria-label={`Actions for ${doc.title}`}
      data-mock-research-menu={id}
      hidden
    >
      <div className="group-context-actions">
        {archived ? (
          <button type="button" role="menuitem" className="control-button" data-mock-context-item>
            <ArchiveIcon size={13} />
            <span>Restore</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              role="menuitem"
              className="control-button"
              data-mock-research-pin={id}
              data-mock-context-item
            >
              <PinIcon size={13} />
              <span>{pinned ? "Unpin" : "Pin"}</span>
            </button>
            <button type="button" role="menuitem" className="control-button" data-mock-context-item>
              <PencilIcon size={13} />
              <span>Rename</span>
            </button>
            {doc.kind === "run" ? (
              <button
                type="button"
                role="menuitem"
                className="control-button"
                data-mock-context-item
              >
                <RefreshCwIcon size={13} />
                <span>Regenerate title</span>
              </button>
            ) : null}
            <div className="context-menu-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="control-button context-menu-has-shortcut"
              data-mock-context-item
            >
              <ArchiveIcon size={13} />
              <span>Archive</span>
              <kbd className="context-menu-shortcut is-keycap">A</kbd>
            </button>
          </>
        )}
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-danger context-menu-has-shortcut"
          data-mock-context-item
        >
          <Trash2Icon size={13} />
          <span>Delete</span>
          <kbd className="context-menu-shortcut is-keycap">D</kbd>
        </button>
      </div>
    </div>
  );
}

// A journal entry's menu, whose items depend on what the entry stands for: a
// note has no link to open, and only a tweet can be refetched. Delete is the
// one item that works here — the undo bar it raises is the point.
function JournalEntryMenu({ entry }: { entry: MockJournalEntry }) {
  return (
    <div
      className="popover-surface popover-surface--context pane-context-menu journal-entry-menu"
      role="menu"
      aria-label="Journal entry actions"
      data-mock-journal-menu={entry.id}
      hidden
    >
      <div className="group-context-actions">
        {entry.kind !== "note" ? (
          <button
            type="button"
            role="menuitem"
            className="control-button context-menu-has-shortcut"
            data-mock-context-item
          >
            <ExternalLinkIcon size={13} />
            <span>{entry.kind === "tweet" ? "Open on X" : "Open link"}</span>
            <kbd className="context-menu-shortcut is-keycap">O</kbd>
          </button>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
        >
          <CopyIcon size={13} />
          <span>{entry.kind === "note" ? "Copy text" : "Copy link"}</span>
          <kbd className="context-menu-shortcut is-keycap">C</kbd>
        </button>
        {entry.kind === "tweet" ? (
          <button
            type="button"
            role="menuitem"
            className="control-button context-menu-has-shortcut"
            data-mock-context-item
          >
            <RotateCwIcon size={13} />
            <span>Refresh tweet</span>
            <kbd className="context-menu-shortcut is-keycap">R</kbd>
          </button>
        ) : null}
        <div className="context-menu-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-danger context-menu-has-shortcut"
          data-mock-journal-delete
          data-mock-context-item
        >
          <Trash2Icon size={13} />
          <span>Delete</span>
          <kbd className="context-menu-shortcut is-keycap">D</kbd>
        </button>
      </div>
    </div>
  );
}

function AppTitlebar({
  mode,
  research,
  sidebarCollapsed,
  transcriptExpanded,
}: {
  mode: SidebarMode;
  research: boolean;
  sidebarCollapsed: boolean;
  transcriptExpanded: boolean;
}) {
  const researchMode = mode === "research";
  const hasRunningResearch = Object.values(MOCK_RESEARCH_DOCS).some((doc) => doc.running);
  return (
    <header className="app-titlebar is-mac">
      <div className="app-titlebar-left">
        <div className="app-titlebar-actions">
          <span className="icon-button app-titlebar-icon-link" title="New" aria-label="New">
            <PlusIcon size={14} />
          </span>
          <span className="icon-button app-titlebar-icon-link" title="Conversation history (⇧⌘H)" aria-label="Conversation history">
            <HistoryIcon size={14} />
          </span>
          <span
            className="icon-button app-titlebar-icon-link"
            data-mock-action="toggle-appearance"
            title="Light mode"
            aria-label="Switch to light mode"
          >
            <SunIcon className="lucide mock-icon-light" size={14} />
            <MoonIcon className="lucide mock-icon-dark" size={14} />
          </span>
          <span
            className="icon-button app-titlebar-icon-link"
            title="Settings (⌘,)"
            aria-label="Settings"
          >
            <SettingsIcon size={14} />
          </span>
          <span
            className={`icon-button app-titlebar-icon-link${sidebarCollapsed ? " is-active" : ""}`}
            data-mock-action="toggle-sidebar"
            data-mock-titlebar-for="terminal"
            title={
              sidebarCollapsed
                ? "Show left sidebar (⇧⌘G)"
                : "Collapse left sidebar (⇧⌘G)"
            }
            aria-label={sidebarCollapsed ? "Show left sidebar" : "Collapse left sidebar"}
            hidden={researchMode}
          >
            <PanelLeftCloseIcon className="lucide mock-icon-hide-sidebar" size={14} />
            <PanelLeftOpenIcon className="lucide mock-icon-show-sidebar" size={14} />
          </span>
        </div>
        {research ? (
          <div
            className="research-folder-switcher is-titlebar"
            data-mock-titlebar-for="research"
            hidden={!researchMode}
          >
            <span className="research-folder-trigger" title="~/code/qmux">
              <FolderIcon size={13} />
              <span className="research-folder-trigger-name">qmux</span>
              <ChevronDownIcon size={12} />
            </span>
          </div>
        ) : null}
        {research ? (
          // Page back/forward and breadcrumb. The app portals these into the
          // titlebar; mockup.js shows the slot on pages and hides it on the feed.
          <div
            className="app-titlebar-research-slot is-left"
            data-mock-titlebar-for="research-page"
            hidden
          >
            <div className="research-history-nav" aria-label="Agents history">
              <span
                className="control-button research-history-button is-disabled"
                data-mock-research-back
                title="Back (⌘[)"
                aria-label="Back"
              >
                <ArrowLeftIcon size={16} />
              </span>
              <span
                className="control-button research-history-button is-disabled"
                data-mock-research-forward
                title="Forward (⌘])"
                aria-label="Forward"
              >
                <ArrowRightIcon size={16} />
              </span>
            </div>
            <div className="research-breadcrumb" aria-label="Agents path">
              <span className="research-breadcrumb-root">
                <span className="control-button" data-mock-research-back-feed>
                  Agents
                </span>
                <span className="research-breadcrumb-separator" aria-hidden="true">
                  /
                </span>
              </span>
              <span>
                <span className="control-button" data-mock-research-crumb />
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <div className="app-titlebar-center">
        <div className="sidebar-mode-toggle is-titlebar" data-mock-mode-toggle>
          <span className={researchMode ? undefined : "is-selected"} data-mock-mode="terminal">
            <SquareTerminalIcon size={14} />
            <span>Terminal</span>
          </span>
          <span className={researchMode ? "is-selected" : undefined} data-mock-mode="research">
            <BookOpenIcon size={14} />
            <span>Agents</span>
            {hasRunningResearch ? (
              <span
                className="research-inline-spinner"
                role="status"
                aria-label="1 agent run in progress"
              >
                <LoaderCircleIcon size={12} />
              </span>
            ) : null}
          </span>
        </div>
      </div>

      <div className="app-titlebar-right">
        <div data-mock-titlebar-for="terminal" hidden={researchMode}>
          <TurnPaneHeader transcriptExpanded={transcriptExpanded} />
        </div>
        {research ? (
          <div
            className="app-titlebar-search"
            data-mock-research-search-wrap
            data-mock-titlebar-for="research"
            hidden={!researchMode}
          >
            <SearchIcon className="lucide app-titlebar-search-icon" size={13} />
            <span className="app-titlebar-search-placeholder" data-mock-research-search-slot>
              Filter questions…
            </span>
            <span className="app-titlebar-search-kbd" aria-hidden="true">
              /
            </span>
          </div>
        ) : null}
        {research ? (
          <div
            className="app-titlebar-research-slot is-right"
            data-mock-titlebar-for="research-page"
            hidden
          >
            <span className="research-document-followup-count" data-mock-research-thread-count />
            <span
              className="icon-button research-trace-toggle"
              data-mock-research-doc-pin
              title="Pin question"
              aria-label="Pin question"
            >
              <PinIcon size={14} />
            </span>
          </div>
        ) : null}
      </div>
    </header>
  );
}

function Sidebar() {
  return (
    <aside className="sidebar is-code-mode">
      <nav className="pane-list">
        {MOCK_GROUPS.map((group, index) => (
          <PaneGroup key={index} group={group} />
        ))}
      </nav>
      <div className="sidebar-actions">
        <div className="sidebar-action-with-hint">
          <span className="control-button">
            <SquareTerminalIcon size={14} />
            <span>New shell</span>
          </span>
        </div>
        <div className="sidebar-action-with-hint">
          <span className="control-button">
            <MessageSquareTextIcon size={14} />
            <span>New agent</span>
          </span>
        </div>
        <div className="sidebar-action-with-hint">
          <span className="control-button sidebar-settings-button">
            <SettingsIcon size={14} />
          </span>
        </div>
      </div>
    </aside>
  );
}

function TerminalRow({ line }: { line: TerminalLine }) {
  return (
    <div className="mock-terminal-line">
      {line.spans.map((span, index) => (
        <span key={index} className={span.tone ? `tt-${span.tone}` : undefined}>
          {span.text}
        </span>
      ))}
      {line.spans.length === 0 ? " " : null}
    </div>
  );
}

function TerminalSession({
  sessionId,
  session,
  stageReplay,
}: {
  sessionId: string;
  session: MockSession;
  stageReplay: boolean;
}) {
  return (
    <div
      className="mock-terminal-screen"
      data-mock-session-view={sessionId}
      hidden={sessionId !== DEFAULT_SESSION_ID}
    >
      {session.terminalBlocks.map((block, blockIndex) => (
        <div
          key={blockIndex}
          className="mock-terminal-block"
          data-step={block.step}
          data-replay-pending={replayPending(stageReplay, sessionId, block.step)}
        >
          {block.lines.map((line, lineIndex) => (
            <TerminalRow key={lineIndex} line={line} />
          ))}
        </div>
      ))}
      <div className="mock-terminal-line mock-terminal-tail">
        <span className="mock-terminal-cursor" />
      </div>
    </div>
  );
}

// `sessionIds` narrows which terminal/transcript pairs a replica carries. The
// sidebar still lists every tab; a replica that is not demonstrating session
// switching has no reason to serialize fourteen scrollbacks to prove it.
function mockSessions(sessionIds?: readonly string[]) {
  const wanted = sessionIds ? new Set(sessionIds) : null;
  return Object.entries(MOCK_SESSIONS).filter(([sessionId]) => !wanted || wanted.has(sessionId));
}

function TerminalPane({
  stageReplay,
  sessionIds,
}: {
  stageReplay: boolean;
  sessionIds?: readonly string[];
}) {
  return (
    <div className="mock-terminal">
      <div className="terminal-pane-toolbar turn-pane-sidebar-controls is-grouped">
        <span className="icon-button turn-pane-header-button" data-mock-action="hide-right" title="Collapse right sidebar (⇧⌘L)" aria-label="Collapse right sidebar">
          <PanelRightCloseIcon size={14} />
        </span>
        <span className="icon-button turn-pane-header-button" data-mock-action="show-right" title="Show right sidebar (⇧⌘L)" aria-label="Show right sidebar">
          <PanelRightOpenIcon size={14} />
        </span>
        <span className="icon-button turn-pane-header-button" data-mock-action="expand-terminal" title="Expand terminal (⌘⇧Enter)" aria-label="Expand terminal">
          <Maximize2Icon className="lucide mock-icon-expand" size={14} />
          <Minimize2Icon className="lucide mock-icon-collapse" size={14} />
        </span>
      </div>
      {mockSessions(sessionIds).map(([sessionId, session]) => (
        <TerminalSession
          key={sessionId}
          sessionId={sessionId}
          session={session}
          stageReplay={stageReplay}
        />
      ))}
    </div>
  );
}

// The transcript thumbnail opens the same high-resolution source in a modal
// overlay. It ships hidden and inert; site/mockup.js promotes its controls when
// the image enhancement is enabled.
function MockImageLightbox() {
  return (
    <div
      className="mock-image-lightbox"
      data-mock-image-lightbox
      role="dialog"
      aria-modal="true"
      aria-label="Expanded transcript image"
      hidden
    >
      <span
        className="control-button mock-image-lightbox-close"
        data-mock-image-close
        aria-label="Close image"
      >
        <XIcon size={14} />
      </span>
      <img
        className="mock-image-lightbox-img"
        data-mock-image-full
        src="/qmux.png"
        alt=""
        width={2704}
        height={1704}
        decoding="async"
      />
    </div>
  );
}

function TurnPaneHeader({ transcriptExpanded = false }: { transcriptExpanded?: boolean }) {
  return (
    <div className="app-titlebar-right-controls">
      <div className="turn-pane-session-control">
        <span className="control-button turn-pane-header-button" data-mock-menu-trigger title="Session actions" aria-label="Session actions">
          <HistoryIcon size={14} />
          <span className="turn-pane-session" hidden>{SESSION_LABEL}</span>
        </span>
        <MockMenu name="session" label="Session actions" className="turn-pane-session-menu" items={[
          { label: "Copy Session ID", disabled: true },
          { label: "Refresh sessions", action: "refresh-sessions" },
          { label: "Select Session", separator: true },
          ...MOCK_GROUPS.flatMap((group) => group.panes.map((pane) => ({
            label: pane.title,
            badge: group.name,
            sessionId: pane.sessionId,
            action: "select-session" as const,
          }))),
        ]} />
      </div>
      <div className="turn-pane-header-controls">
        <span
          className="control-button turn-pane-header-button"
          data-mock-action="prompt-library"
          title="Prompt library"
          aria-label="Prompt library"
        >
          <BookMarkedIcon size={14} />
        </span>
        <div className="notification-journal">
          <span
            className="control-button turn-pane-header-button"
            data-mock-action="journal"
            title="Journal"
            aria-label="Journal"
          >
            <BellIcon size={14} />
            <span className="notification-journal-unread-dot" data-mock-log-unread />
          </span>
        </div>
        <span
          className="control-button turn-pane-header-button"
          data-mock-action="browser"
          title="Show browser (⌘⇧B)"
          aria-label="Show browser"
        >
          <GlobeIcon size={14} />
        </span>
        <span
          className="control-button turn-pane-header-button artifact-tray-toggle is-active"
          data-mock-action="artifacts"
          title="Hide artifact tray"
          aria-label="Hide artifact tray"
        >
          <PaperclipIcon size={14} />
          <span className="artifact-tray-badge">{ARTIFACT_COUNT}</span>
        </span>
        <span
          className="control-button turn-pane-header-button"
          data-mock-action="expand-transcript"
          title={
            transcriptExpanded
              ? "Restore transcript (⌘⇧E / Ctrl+Shift+E)"
              : "Expand transcript (⌘⇧E / Ctrl+Shift+E)"
          }
          aria-label={transcriptExpanded ? "Restore transcript" : "Expand transcript"}
        >
          <Maximize2Icon className="lucide mock-icon-expand" size={14} />
          <Minimize2Icon className="lucide mock-icon-collapse" size={14} />
        </span>

      </div>
    </div>
  );
}

interface MockMenuItem {
  label: string;
  badge?: string;
  disabled?: boolean;
  action?: "pin-user-message" | "queue-split" | "select-session" | "refresh-sessions";
  sessionId?: string;
  separator?: boolean;
}

function MockMenu({
  name,
  label,
  items,
  className,
}: {
  name: string;
  label: string;
  items: MockMenuItem[];
  className: string;
}) {
  return (
    <div
      className={`popover-surface popover-surface--context ${className}`}
      data-mock-menu={name}
      role="menu"
      aria-label={label}
      hidden
    >
      {items.map((item) => item.separator ? (
        name === "session" ? <div key={item.label}>
          <div className="menu-divider" role="separator" />
          <div className="turn-pane-session-menu-label">{item.label}</div>
        </div> : <div key={item.label} className="menu-divider" role="separator" />
      ) : (
        <span
          className={`menu-item turn-message-menu-item${item.disabled ? " is-disabled" : ""}`}
          data-mock-menu-item
          data-mock-menu-action={item.action}
          data-mock-history-session={item.sessionId}
          role={item.action && item.action !== "refresh-sessions" ? "menuitemcheckbox" : "menuitem"}
          aria-checked={item.action === "select-session" ? item.sessionId === DEFAULT_SESSION_ID
            : item.action && item.action !== "refresh-sessions" ? item.action === "pin-user-message" : undefined}
          aria-disabled={item.disabled || undefined}
          key={item.label}
        >
          {item.action === "pin-user-message" ? <PinIcon size={14} /> : null}
          {item.action === "queue-split" ? <SquareCenterlineDashedVerticalIcon size={14} /> : null}
          <span className="turn-message-menu-label">{item.label}</span>
          {item.badge ? <span className="turn-message-menu-badge">{item.badge}</span> : null}
        </span>
      ))}
    </div>
  );
}

const USER_MESSAGE_MENU: MockMenuItem[] = [
  { label: "Regenerate title" },
  { label: "Fork from here", badge: "Preview" },
  { label: "Copy message" },
  { label: "Copy handoff" },
  { label: "Save to prompt library" },
];

const AGENT_MESSAGE_MENU: MockMenuItem[] = [
  { label: "Fork from here", badge: "Preview" },
  { label: "Copy response" },
  { label: "Copy handoff" },
];

function TurnHeader({ label }: { label: string }) {
  const menuItems = label === "You" ? USER_MESSAGE_MENU : AGENT_MESSAGE_MENU;
  return (
    <header>
      <span className="turn-card-role-label">{label}</span>
      <span className="turn-message-menu">
        <span className="turn-message-menu-trigger" data-mock-menu-trigger>
          <EllipsisIcon size={14} />
        </span>
        <MockMenu
          name="message"
          label={`${label} message options`}
          items={menuItems}
          className="turn-message-menu-popover"
        />
      </span>
    </header>
  );
}

// Saved prompts, dropped into the composer on click. The search filters for
// real — a field that looked like it searched but did not would be worse than
// no field at all.
function PromptLibrarySection({
  label,
  path,
  prompts,
}: {
  label: string;
  path?: string;
  prompts: { name: string; text: string }[];
}) {
  return (
    <div className="prompt-library-section" role="group" aria-label={label}>
      <div className="prompt-library-section-header">
        <div className="prompt-library-section-heading">
          <span className="prompt-library-section-label">{label}</span>
          {path ? (
            <span className="prompt-library-section-path" title={path}>
              {path}
            </span>
          ) : null}
        </div>
        <span
          className="icon-button prompt-library-icon-button"
          title={`New ${label.toLowerCase()} prompt`}
          aria-label={`New ${label} prompt`}
        >
          <PlusIcon size={12} />
        </span>
      </div>
      {prompts.map((prompt) => (
        <div className="prompt-library-item" key={prompt.name}>
          <span className="prompt-library-item-main" data-mock-prompt={prompt.text}>
            <span className="prompt-library-item-name">/{prompt.name}</span>
            <span className="prompt-library-item-text">{prompt.text}</span>
          </span>
        </div>
      ))}
      <div className="prompt-library-empty" hidden>
        No matches
      </div>
    </div>
  );
}

function PromptLibrary() {
  const globalPrompts = SAVED_PROMPTS.filter((prompt) => prompt.scope === "global");
  const projectPrompts = SAVED_PROMPTS.filter((prompt) => prompt.scope === "project");
  return (
    <div
      className="popover-surface prompt-library-menu"
      data-mock-panel="prompt-library"
      hidden
      role="menu"
      aria-label="Prompt library"
    >
      <input
        className="prompt-library-search"
        type="search"
        placeholder="Search prompts…"
        aria-label="Search saved prompts"
      />
      <div className="prompt-library-list">
        <PromptLibrarySection label="Global" prompts={globalPrompts} />
        <div className="prompt-library-divider" role="separator" />
        <PromptLibrarySection label="Project" path="~/code/qmux" prompts={projectPrompts} />
      </div>
    </div>
  );
}

// Current and past `qmux send` notifications. The script marks items read,
// mutes overlay toasts, and confirms before clearing one.
function NotificationJournal() {
  return (
    <div
      className="popover-surface notification-journal-menu"
      data-mock-panel="journal"
      hidden
    >
      <div className="notification-journal-toolbar">
        <span
          className="notification-journal-toggle"
          role="checkbox"
          aria-checked="true"
          data-mock-log-show
        >
          <span className="notification-journal-checkbox">
            <CheckIcon size={10} strokeWidth={3} />
          </span>
          Show notifications
        </span>
        <span className="control-button notification-journal-mark-all" data-mock-log-mark-all>
          Mark all read
        </span>
      </div>
      <div className="notification-journal-feed" role="feed" aria-label="Notifications">
        {MOCK_NOTIFICATIONS.map((item) => (
          <article
            className={`notification-journal-item${item.unread ? " is-unread" : ""}`}
            data-mock-log-item={item.id}
            key={item.id}
          >
            <div className="notification-journal-item-heading">
              {item.unread ? (
                <span className="notification-journal-item-dot" data-mock-log-dot />
              ) : null}
              <strong>{item.title}</strong>
              <time className="notification-journal-item-time">{item.age}</time>
            </div>
            <p className="notification-journal-item-body">{item.body}</p>
            <div className="notification-journal-item-actions">
              {item.id === "ci-main" ? (
                <span className="control-button" data-mock-log-open>
                  Open pane
                </span>
              ) : null}
              {item.unread ? (
                <span className="control-button" data-mock-log-read>
                  Mark read
                </span>
              ) : null}
              <span
                className="control-button notification-journal-clear"
                data-mock-log-clear
                aria-label={`Clear ${item.title}`}
              >
                <XIcon size={13} />
                Clear
              </span>
            </div>
          </article>
        ))}
        <p className="notification-journal-empty" hidden>
          No notifications yet
        </p>
      </div>
    </div>
  );
}

function NotificationJournalConfirm() {
  return (
    <div
      className="confirm-dialog-backdrop"
      data-mock-log-confirm
      hidden
    >
      <div className="confirm-dialog" role="dialog" aria-modal="true" aria-label="Clear notification">
        <p data-mock-log-confirm-message>Clear this notification? This cannot be undone.</p>
        <div className="confirm-dialog-actions">
          <span className="control-button" data-mock-log-confirm-cancel>
            Cancel
          </span>
          <span className="control-button" data-mock-log-confirm-ok>
            Clear
          </span>
        </div>
      </div>
    </div>
  );
}

// The tray of files this agent opened with `qmux open`. Opening an HTML one
// hands it to the browser overlay, which is what the app does with it.
function ArtifactTray() {
  return (
    <div className="artifact-tray" data-mock-panel="artifacts">
      <div className="artifact-tray-titlebar">
        <PaperclipIcon className="lucide artifact-tray-clip" size={11} />
        <span className="artifact-tray-label">Artifacts</span>
        <span
          className="artifact-tray-chrome-button"
          title="Clear artifacts"
          aria-label="Clear artifacts"
        >
          <Trash2Icon size={10} />
        </span>
        <span
          className="artifact-tray-chrome-button"
          title="Collapse artifacts"
          aria-label="Collapse artifacts"
        >
          <MinusIcon size={10} />
        </span>
        <span
          className="artifact-tray-chrome-button"
          data-mock-action="artifacts"
          title="Hide artifact tray"
          aria-label="Hide artifact tray"
        >
          <XIcon size={10} />
        </span>
      </div>
      <div className="artifact-tray-body">
        {ARTIFACTS.map((artifact) => (
          <span className="artifact-tray-row" key={artifact.name} data-mock-artifact={artifact.name}>
            <span className="artifact-tray-thumb">
              {artifact.name === "site/qmux.png" ? (
                <img src="/qmux.png" alt="" />
              ) : (
                <FileTextIcon size={11} />
              )}
            </span>
            <span className="artifact-tray-name" title={artifact.name}>
              {artifact.name.split("/").pop()}
            </span>
            <span className="artifact-tray-meta">{artifact.meta}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

// The browser overlay floats over the terminal, inset from the window edges and
// clear of the turn pane, previewing whatever the agent is building.
function BrowserOverlay() {
  return (
    <div className="browser-overlay" data-mock-panel="browser" hidden>
      <div className="browser-overlay-nav">
        <span
          className="icon-button browser-overlay-button browser-overlay-close-button"
          data-mock-action="browser"
          title="Hide browser"
          aria-label="Hide browser"
        >
          <XIcon size={14} />
        </span>
        <div className="browser-overlay-history-controls" role="group" aria-label="Page history">
          <span className="icon-button browser-overlay-button" title="Go back" aria-label="Go back">
            <ArrowLeftIcon size={14} />
          </span>
          <span
            className="icon-button browser-overlay-button"
            title="Go forward"
            aria-label="Go forward"
          >
            <ArrowRightIcon size={14} />
          </span>
        </div>
        <span className="browser-overlay-nav-form">
          <input
            className="browser-overlay-url"
            data-mock-browser-url
            type="text"
            readOnly
            value={BROWSER_URL}
            aria-label="Address"
          />
        </span>
        <div className="browser-overlay-nav-controls">
          <span
            className="browser-preview-mode-label"
            data-mock-preview-mode
            title="Preview this HTML file on its own. In qmux, choose View as site to load assets from its project folder."
            hidden
          >
            View as file
          </span>
          <span
            className="icon-button browser-overlay-button"
            title="Expand browser to full width"
            aria-label="Expand browser to full width"
          >
            <ExpandIcon size={14} />
          </span>
          <span
            className="icon-button browser-overlay-button"
            title="Refresh browser"
            aria-label="Refresh browser"
          >
            <RotateCwIcon size={14} />
          </span>
          <span
            className="icon-button browser-overlay-button"
            title="Open in external browser"
            aria-label="Open in external browser"
          >
            <ExternalLinkIcon size={14} />
          </span>
        </div>
      </div>
      <div className="browser-overlay-page" data-mock-browser-kind="default">
        <div className="mock-youtube" data-mock-browser-page="default">
          <div className="mock-youtube-header">
            <Menu size={17} />
            <span className="mock-youtube-brand"><span aria-hidden="true">▶</span>YouTube</span>
            <span className="mock-youtube-search"><span>Rick Astley</span><SearchIcon size={16} /></span>
            <span className="mock-youtube-round"><Mic size={15} /></span>
            <span className="mock-youtube-account">Q</span>
          </div>
          <div className="mock-youtube-player">
          <img
            className="mock-youtube-video"
            data-mock-video
            src="/video-poster.jpg"
            width={638}
            height={496}
            alt="Rick Astley dancing — silent animated loop"
          />
          <div className="mock-youtube-player-chrome" aria-hidden="true">
            <div className="mock-youtube-progress"><span /></div>
            <div className="mock-youtube-player-tools"><Pause size={16} fill="currentColor" /><VolumeX size={16} /><span>0:43 / 3:33</span><span className="mock-youtube-player-spacer" /><SettingsIcon size={16} /><Maximize size={16} /></div>
          </div>
          </div>
          <h4>Rick Astley - Never Gonna Give You Up (Official Music Video)</h4>
          <div className="mock-youtube-channel">
            <img className="mock-youtube-avatar" src="/video-poster.jpg" alt="" />
            <span className="mock-youtube-channel-name"><strong>Rick Astley <CheckIcon size={11} /></strong><small>4.5M subscribers</small></span>
            <span className="mock-youtube-subscribe">Subscribe</span>
          </div>
          <div className="mock-youtube-actions" aria-hidden="true">
            <span className="mock-youtube-pill"><ThumbsUp size={15} />18M<i /><ThumbsDown size={15} /></span>
            <span className="mock-youtube-pill"><Share2 size={15} />Share</span>
            <span className="mock-youtube-pill"><EllipsisIcon size={17} /></span>
          </div>
          <div className="mock-youtube-description"><strong>1.6B views &nbsp; 16 years ago</strong><span>Rick Astley — Never Gonna Give You Up (Official Music Video)</span><span className="mock-youtube-tags">#RickAstley #NeverGonnaGiveYouUp #OfficialMusicVideo</span><strong>…more</strong></div>
          <div className="mock-youtube-comments">
            <div className="mock-youtube-comments-heading"><strong>2.4M Comments</strong><span><ListFilter size={16} />Sort by</span></div>
            <div className="mock-youtube-add-comment"><span className="mock-youtube-account">Q</span><span>Add a comment...</span></div>
            {[
              { name: "@justonemoretab", age: "1 week ago", avatar: "J", color: "#846246", text: "The only dependency that never lets you down.", likes: "8.4K", replies: "64 replies" },
            ].map((comment) => (
              <div className="mock-youtube-comment" key={comment.name}>
                <span className="mock-youtube-avatar" style={{ background: comment.color }}>{comment.avatar}</span>
                <div className="mock-youtube-comment-body"><div className="mock-youtube-comment-author"><strong>{comment.name}</strong><span>{comment.age}</span><EllipsisVerticalIcon size={15} /></div><p>{comment.text}</p><div className="mock-youtube-comment-actions"><ThumbsUp size={13} /><span>{comment.likes}</span><ThumbsDown size={13} /><strong>Reply</strong></div><span className="mock-youtube-replies"><ChevronDownIcon size={15} />{comment.replies}</span></div>
              </div>
            ))}
          </div>
        </div>
        <div className="mock-preview" data-mock-browser-page="artifact" hidden>
          <p className="mock-preview-eyebrow">qmux &middot; landing preview</p>
          <h4>Interactive session mock</h4>
          <p className="mock-preview-figure">14 sessions rendered</p>
          <div className="mock-preview-row">
            <span className="mock-preview-name">qmux default transcript</span>
            <span className="mock-preview-pass">active</span>
          </div>
          <div className="mock-preview-row">
            <span className="mock-preview-name">inline transcript image</span>
            <span className="mock-preview-pass">rendered</span>
          </div>
          <div className="mock-preview-row">
            <span className="mock-preview-name">server tests</span>
            <span className="mock-preview-pass">19 passing</span>
          </div>
        </div>
        <div
          className="mock-preview mock-visualization-preview"
          data-mock-browser-page="visualization"
          hidden
        >
          <p className="mock-preview-eyebrow">qmux &middot; interactive visualization</p>
          <h4>Recent activity design</h4>
          <p className="mock-preview-figure">Agents / Recent activity</p>
          <div className="mock-preview-row">
            <span className="mock-preview-name">Recent Activity and agents feed</span>
            <span className="mock-preview-pass">preview</span>
          </div>
          <div className="mock-preview-row">
            <span className="mock-preview-name">Activity timeline</span>
            <span className="mock-preview-pass">controls</span>
          </div>
          <div className="mock-preview-row">
            <span className="mock-preview-name">Local HTML fragment</span>
            <span className="mock-preview-pass">sandboxed</span>
          </div>
        </div>
      </div>
    </div>
  );
}

// The sidebar's right-click menus, exactly as the app pairs them: a tab's
// context menu carries its details above the action list, and a group's menu
// opens from the … button or a right-click on the group's background. They
// ship hidden at the window's root so the script can position them against
// the replica rather than the page; every item dismisses except the collapse
// toggle, which flips in place the way the app's does.
const TAB_STATUS_LABELS: Record<MockPane["status"], [string, string]> = {
  active: ["Running", "active"],
  idle: ["Idle", "idle"],
  done: ["Done", "done"],
  attention: ["Awaiting input", "attention"],
};

function PaneTabMenu({ pane }: { pane: MockPane }) {
  const session = MOCK_SESSIONS[pane.sessionId];
  const details = MOCK_TAB_DETAILS[pane.sessionId];
  const [statusLabel, statusTone] = TAB_STATUS_LABELS[pane.status];
  return (
    <div
      className="popover-surface popover-surface--context pane-context-menu"
      role="dialog"
      aria-label={`${pane.title} details`}
      data-mock-tab-menu={pane.sessionId}
      hidden
    >
      <dl className="pane-context-details">
        <div className={`pane-context-status-row status-${statusTone}`}>
          <dt>Agent</dt>
          <dd>{statusLabel}</dd>
        </div>
        <div>
          <dt>Directory</dt>
          <dd>~/code/{session.project}</dd>
        </div>
        {details?.branch ? (
          <div>
            <dt>Branch</dt>
            <dd>{details.branch}</dd>
          </div>
        ) : null}
      </dl>
      <div className="pane-context-actions" role="menu" aria-label="Tab actions">
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
        >
          <PanelBottomCloseIcon size={13} />
          <span>Add split below</span>
          <kbd className="context-menu-shortcut">⌘D</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
        >
          <Columns2Icon size={13} />
          <span>Add split to the right</span>
          <kbd className="context-menu-shortcut">⌘⇧D</kbd>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <Columns2Icon size={13} />
          <span>Split left and right</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <PanelBottomCloseIcon size={13} />
          <span>Join with terminal below</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <PanelBottomOpenIcon size={13} />
          <span>Detach from split</span>
        </button>
        <div className="context-menu-divider" role="separator" />
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <GitBranchIcon size={13} />
          <span>Fork session</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <PanelBottomCloseIcon size={13} />
          <span>Fork session in split</span>
        </button>
        <div className="context-menu-divider" role="separator" />
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <GitBranchIcon size={13} />
          <span>Branches and worktrees…</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <FolderGit2Icon size={13} />
          <span>Open worktree</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <FolderGit2Icon size={13} />
          <span>Fork session in worktree</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <MessageSquareTextIcon size={13} />
          <span>Export to Agents…</span>
        </button>
        <div className="context-menu-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-danger"
          data-mock-context-item
          aria-label={`Close ${pane.title}`}
        >
          <XIcon size={13} />
          <span>Close tab</span>
        </button>
      </div>
    </div>
  );
}

function PaneGroupMenu({ group }: { group: MockGroup }) {
  return (
    <div
      className="popover-surface popover-surface--context pane-context-menu group-context-menu"
      role="menu"
      aria-label="Group options"
      data-mock-group-menu={group.name}
      hidden
    >
      <div className="group-context-actions">
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <FolderIcon size={13} />
          <span>Change directory</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
        >
          <PencilIcon size={13} />
          <span>Rename group</span>
          <kbd className="context-menu-shortcut is-keycap">R</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
          data-mock-menu-collapse
        >
          <span className="mock-menu-icon-expand" hidden={!group.collapsed}>
            <ChevronsUpDownIcon size={13} />
          </span>
          <span className="mock-menu-icon-collapse" hidden={group.collapsed}>
            <ChevronsDownUpIcon size={13} />
          </span>
          <span className="mock-menu-label-expand" hidden={!group.collapsed}>
            Expand group
          </span>
          <span className="mock-menu-label-collapse" hidden={group.collapsed}>
            Collapse group
          </span>
          <span className="context-menu-shortcut-options" hidden={!group.collapsed} aria-label="C or E">
            <kbd className="context-menu-shortcut is-keycap">C</kbd>
            <span aria-hidden="true">/</span>
            <kbd className="context-menu-shortcut is-keycap">E</kbd>
          </span>
          <kbd className="context-menu-shortcut is-keycap mock-menu-keycap" hidden={group.collapsed}>
            C
          </kbd>
        </button>
        <div className="context-menu-divider" role="separator" />
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <SquareTerminalIcon size={13} />
          <span>New shell</span>
        </button>
        <button type="button" role="menuitem" className="control-button" data-mock-context-item>
          <MessageSquareTextIcon size={13} />
          <span>New agent</span>
        </button>
        <div className="context-menu-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-has-shortcut"
          data-mock-context-item
        >
          <PlusIcon size={13} />
          <span>New group...</span>
          <kbd className="context-menu-shortcut">⌘⇧N</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          className="control-button context-menu-danger"
          data-mock-context-item
        >
          <XIcon size={13} />
          <span>Close group</span>
        </button>
      </div>
    </div>
  );
}

function TranscriptDisclosure({ text, role = "user", step = 0, pending }: {
  text: string;
  role?: string;
  step?: number;
  pending?: string;
}) {
  const label = transcriptDisclosureLabel(text, role) ?? "Instructions";
  return (
    <article className={`turn-card role-${role} is-tagged-instruction-message`} data-step={step} data-replay-pending={pending}>
      <div className="turn-blocks">
        <div className="tagged-user-instruction is-collapsed">
          <span className="control-button tagged-user-instruction-toggle" data-mock-disclosure title={`Show ${label}`}>{label}</span>
          <p className="turn-text is-tagged-instruction" data-mock-disclosure-body hidden>{text}</p>
        </div>
      </div>
    </article>
  );
}

function TranscriptSession({
  sessionId,
  session,
  stageReplay,
}: {
  sessionId: string;
  session: MockSession;
  stageReplay: boolean;
}) {
  const isWorking = MOCK_GROUPS.some((group) =>
    group.panes.some((pane) => pane.sessionId === sessionId && pane.status === "active"),
  );
  return (
    <div
      className="turn-timeline"
      data-mock-pinned-user="true"
      data-mock-session-view={sessionId}
      hidden={sessionId !== DEFAULT_SESSION_ID}
    >
      {session.userTurn.tags.map((tag) => (
        <TranscriptDisclosure key={tag} text={tag === "<environment_context>"
          ? `<environment_context>\n<cwd>/Users/example/Code/${session.project}</cwd>\n</environment_context>`
          : "<INSTRUCTIONS>\nFollow the repository guidelines and run checks appropriate to the change.\n</INSTRUCTIONS>"} />
      ))}
      <article className="turn-card role-user" data-step={0}>
        <TurnHeader label="You" />
        <div className="turn-blocks">
          <div className="turn-message-block">
            <p className="turn-text">{session.userTurn.text}</p>
          </div>
        </div>
      </article>

      {/* Only the first message of a consecutive agent run carries the role
          label; continuations after a tool group drop it, as the app does. */}
      {session.agentTurn.map((item, index) =>
        item.type === "paragraph" ? (
          <article
            key={index}
            className="turn-card role-assistant"
            data-step={item.step}
            data-replay-pending={replayPending(stageReplay, sessionId, item.step)}
          >
            {index === 0 ? <TurnHeader label="Codex" /> : null}
            <div className="turn-blocks">
              <div className="turn-message-block">
                <div className="turn-markdown">
                  <p>
                    {item.runs.map((run, runIndex) =>
                      run.code ? (
                        <code key={runIndex}>{run.text}</code>
                      ) : (
                        <span key={runIndex}>{run.text}</span>
                      ),
                    )}
                  </p>
                </div>
              </div>
            </div>
          </article>
        ) : item.type === "metadata" ? (
          <TranscriptDisclosure key={index} text={item.text} role={item.role} step={item.step} pending={replayPending(stageReplay, sessionId, item.step)} />
        ) : item.type === "image" ? (
          <article
            key={index}
            className="turn-card role-assistant turn-image-card"
            data-step={item.step}
            data-replay-pending={replayPending(stageReplay, sessionId, item.step)}
          >
            <div className="turn-blocks">
              <div className="turn-message-block">
                <figure className="turn-image-embed">
                  <span
                    className="turn-image-thumb"
                    data-mock-image-src={item.src}
                    data-mock-image-alt={item.alt}
                  >
                    <img
                      className="turn-image"
                      src={item.src}
                      alt={item.alt}
                      width={2704}
                      height={1704}
                      decoding="async"
                    />
                  </span>
                </figure>
              </div>
            </div>
          </article>
        ) : item.type === "visualization" ? (
          <article
            key={index}
            className="turn-card role-assistant turn-visualization-card"
            data-step={item.step}
            data-replay-pending={replayPending(stageReplay, sessionId, item.step)}
          >
            <div className="turn-blocks">
              <div className="turn-message-block">
                <span
                  className="turn-visualization-attachment"
                  data-mock-visualization={item.file}
                  data-mock-visualization-title={item.title}
                >
                  <span className="turn-visualization-attachment-icon">
                    <FileCode2Icon />
                  </span>
                  <span className="turn-visualization-attachment-copy">
                    <strong>{item.title}</strong>
                    <span>Interactive visualization</span>
                  </span>
                  <span className="turn-visualization-attachment-action">
                    Open
                    <ExternalLinkIcon />
                  </span>
                </span>
              </div>
            </div>
          </article>
        ) : (
          <div
            key={index}
            className="activity-group-block is-root-activity"
            data-step={item.step}
            data-replay-pending={replayPending(stageReplay, sessionId, item.step)}
          >
            <div className="activity-summary">
              <span className="activity-group-label is-tool-group">{item.label}</span>
            </div>
          </div>
        ),
      )}

      {isWorking ? (
        <div className="turn-thinking" data-step={1}>
          <span className="turn-thinking-dot" />
          <span className="turn-thinking-label">Working…</span>
        </div>
      ) : null}
    </div>
  );
}

function Transcript({
  stageReplay,
  sessionIds,
}: {
  stageReplay: boolean;
  sessionIds?: readonly string[];
}) {
  return (
    <>
      {mockSessions(sessionIds).map(([sessionId, session]) => (
        <TranscriptSession
          key={sessionId}
          sessionId={sessionId}
          session={session}
          stageReplay={stageReplay}
        />
      ))}
    </>
  );
}

function Composer() {
  const composerMenuItems: MockMenuItem[] = [
    { label: "Pin user message at top", action: "pin-user-message" },
    { label: "Split transcript and queue", action: "queue-split" },
    { label: "Layout options", separator: true },
    { label: "Save current draft as prompt", disabled: true },
    { label: "Copy handoff" },
    { label: "Copy queued messages", disabled: true },
    { label: "Copy transcript" },
    { label: "Copy transcript as JSON" },
    { label: "Publish transcript…" },
  ];
  return (
    <div className="turn-sidebar-input">
      <div className="native-input">
        <div className="mock-textarea">{COMPOSER_PLACEHOLDER}</div>
        <div className="native-input-submit-actions">
          <span className="composer-menu">
            <span className="link-button composer-menu-trigger" data-mock-menu-trigger>
              <EllipsisVerticalIcon size={15} />
            </span>
            <MockMenu
              name="composer"
              label="More composer actions"
              items={composerMenuItems}
              className="composer-menu-popover"
            />
          </span>
          <span className="control-button">
            <span>Send Now</span>
          </span>
          <span className="queue-button-group">
            <span className="control-button queue-button queue-button-main">
              <span>Queue</span>
            </span>
            <span className="control-button queue-menu-button">
              <ChevronDownIcon size={14} />
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

// `labelledBy` lets a caption outside the component name it, so a page that
// already describes the shot does not make screen readers hear it twice.
// Enhancements the client script may run, in the order it applies them. Passing
// a shorter list ships a quieter demo without touching the markup.
export const MOCKUP_FEATURES = [
  "replay",
  "queue",
  "groups",
  "sessions",
  "panes",
  "panels",
  "menus",
  "sidebar-menus",
  "images",
  "disclosures",
] as const;

// The research replica's own set. Agents mode has its own list, stage, and
// composer, so it enhances none of the terminal surfaces — and the terminal
// half it keeps behind the mode toggle stays the inert finished state.
export const RESEARCH_MOCKUP_FEATURES = ["research", "journal", "research-menus", "disclosures"] as const;

export default function AppMockup({
  labelledBy,
  features = MOCKUP_FEATURES,
  initialSidebarCollapsed = false,
  initialTranscriptExpanded = false,
  initialSidebarMode = "terminal",
  sessionIds,
}: {
  labelledBy?: string;
  features?: readonly string[];
  initialSidebarCollapsed?: boolean;
  initialTranscriptExpanded?: boolean;
  initialSidebarMode?: SidebarMode;
  /** Which sessions ship a terminal/transcript pair; every tab is listed. */
  sessionIds?: readonly string[];
}) {
  const stageReplay = features.includes("replay");
  // Agents mode's markup follows either the feature or the rendered mode: a
  // replica that opens in it is complete whether or not the script ever runs.
  // The gates further down work the other way round — a surface that only ever
  // exists to be opened (a menu, a modal, the lightbox) ships only where
  // something can open it. What is visible is never conditional.
  const research = features.includes("research") || initialSidebarMode === "research";
  const shellClassName = [
    "app-shell",
    "has-turn-sidebar",
    initialSidebarCollapsed ? "is-sidebar-collapsed" : "",
    initialTranscriptExpanded ? "is-transcript-expanded" : "",
    initialSidebarMode === "research" ? "is-research-mode" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="app-mockup-frame">
      <div
        className="app-mockup"
        role="img"
        aria-labelledby={labelledBy}
        aria-label={
          labelledBy
            ? undefined
            : initialSidebarMode === "research"
              ? RESEARCH_MOCKUP_LABEL
              : MOCKUP_LABEL
        }
        data-mock-features={features.join(" ")}
      >
        <TrafficLights />
        <div className={shellClassName}>
          <AppTitlebar
            mode={initialSidebarMode}
            research={research}
            sidebarCollapsed={initialSidebarCollapsed}
            transcriptExpanded={initialTranscriptExpanded}
          />
          <Sidebar />
          <TerminalPane stageReplay={stageReplay} sessionIds={sessionIds} />
          {features.includes("panels") ? <BrowserOverlay /> : null}
          <div className="turn-pane">
            <div className="turn-sidebar">
              {features.includes("panels") ? <PromptLibrary /> : null}
              {features.includes("panels") ? <NotificationJournal /> : null}
              <ArtifactTray />
              <Transcript stageReplay={stageReplay} sessionIds={sessionIds} />
              <Composer />
            </div>
          </div>
          {research ? <ResearchStage initialView={FEED_VIEW_ID} /> : null}
        </div>
        {features.includes("images") ? <MockImageLightbox /> : null}
        {features.includes("sidebar-menus")
          ? MOCK_GROUPS.map((group) => <PaneGroupMenu key={group.name} group={group} />)
          : null}
        {features.includes("sidebar-menus")
          ? MOCK_GROUPS.flatMap((group) =>
              group.panes.map((pane) => <PaneTabMenu key={pane.sessionId} pane={pane} />),
            )
          : null}
        {features.includes("panels") ? <NotificationJournalConfirm /> : null}
        {features.includes("research-menus")
          ? Object.keys(MOCK_RESEARCH_DOCS).map((id) => <ResearchRowMenu key={id} id={id} />)
          : null}
        {/* An entry's menu belongs to the journal feature, which owns the one
            item here that acts: the removal, and the undo bar it raises. */}
        {features.includes("journal")
          ? MOCK_JOURNAL_ENTRIES.map((entry) => (
              <JournalEntryMenu key={entry.id} entry={entry} />
            ))
          : null}
      </div>
      <span className="mock-demo-status" role="status" aria-live="polite" />
    </div>
  );
}
