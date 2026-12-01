import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  Archive,
  ArchiveRestore,
  FileText,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  RefreshCw,
  Terminal,
  Trash2,
} from "lucide-react";
import type { AgentAdapterMetadata, GroupInfo, ResearchTreeSummary } from "../../types";
import type { ResearchFolderScope } from "../../lib/researchScope";
import { isEditableTarget } from "../../lib/appHelpers";
import { adapterIconFor } from "../../lib/adapterIcons";
import {
  filterResearchFeedTrees,
  formatResearchRelativeTime,
  groupResearchFeedByDay,
  nextResearchFeedFocusIndex,
  researchFeedDisplayQuestion,
  researchFeedFilterCounts,
  researchFeedTimestamp,
  type ResearchFeedFilter,
} from "../../lib/researchFeed";
import {
  Button,
  Dialog,
  DialogActions,
  DialogForm,
  DialogRoot,
  DialogTitle,
  Input,
  Menu,
  MenuItem,
  PopoverPortal,
  useAnchoredPopover,
} from "../ui";
import TranscriptMarkdown from "../TranscriptMarkdown";
import NewResearchDialog from "./NewResearchDialog";
import ResearchModelLabel from "./ResearchModelLabel";

interface ResearchFeedProps {
  visible: boolean;
  trees: ResearchTreeSummary[];
  archivedTrees: ResearchTreeSummary[];
  starredIds: string[];
  workspaceScope: ResearchFolderScope;
  researchFolders: GroupInfo[];
  searchQuery: string;
  adapters: AgentAdapterMetadata[];
  requireCmdEnterToSend: boolean;
  onOpenAgentSettings: () => void;
  onCreateResearch: (input: {
    prompt: string;
    adapter: string;
    model: string | null;
    effort: string | null;
    workspaceId: string | null;
  }) => Promise<void>;
  onSelectTree: (treeId: string) => void;
  onTogglePin: (treeId: string) => void;
  onOpenJournal: () => void;
  onOpenLinkedPane: (paneId: string) => void;
  onRenameTree: (treeId: string, title: string) => Promise<void>;
  onRegenerateTitle: (treeId: string) => Promise<void>;
  onArchiveTree: (treeId: string) => Promise<void>;
  onRestoreTree: (treeId: string) => Promise<void>;
  onRemoveTree: (treeId: string) => Promise<void>;
}

const MAX_RAIL_PINS = 8;

/** Which way a key moves the filter selection. The tabs stack vertically in
 * the wide rail and run horizontally in the narrow filter row, so only the
 * arrows along the current axis move. */
function filterKeyStep(key: string, tablist: HTMLElement): "next" | "prev" | "edge" | null {
  if (key === "Home" || key === "End") {
    return "edge";
  }
  const vertical = getComputedStyle(tablist).flexDirection === "column";
  if (key === (vertical ? "ArrowDown" : "ArrowRight")) return "next";
  if (key === (vertical ? "ArrowUp" : "ArrowLeft")) return "prev";
  return null;
}

const FILTER_DEFS: { id: ResearchFeedFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "pinned", label: "Pinned" },
  { id: "unread", label: "Unread" },
  { id: "documents", label: "Documents" },
  { id: "archived", label: "Archived" },
];

export default function ResearchFeed({
  visible,
  trees,
  archivedTrees,
  starredIds,
  workspaceScope,
  researchFolders,
  searchQuery,
  adapters,
  requireCmdEnterToSend,
  onOpenAgentSettings,
  onCreateResearch,
  onSelectTree,
  onTogglePin,
  onOpenJournal,
  onOpenLinkedPane,
  onRenameTree,
  onRegenerateTitle,
  onArchiveTree,
  onRestoreTree,
  onRemoveTree,
}: ResearchFeedProps) {
  const [filter, setFilter] = useState<ResearchFeedFilter>("all");
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [menuTreeId, setMenuTreeId] = useState<string | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const keyboardNavTickRef = useRef(0);
  const [keyboardNavTick, setKeyboardNavTick] = useState(0);

  const [renamingTree, setRenamingTree] = useState<ResearchTreeSummary | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingTree, setDeletingTree] = useState<ResearchTreeSummary | null>(null);
  const [removingTreeId, setRemovingTreeId] = useState<string | null>(null);
  const [treeRemovalError, setTreeRemovalError] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const pinnedSet = useMemo(() => new Set(starredIds), [starredIds]);
  // Pinned questions for the rail, in pin order. The rail shows at most
  // MAX_RAIL_PINS so it stays shorter than the window; the Pinned filter
  // shows the rest.
  const pinnedTrees = useMemo(() => {
    const byId = new Map(trees.map((tree) => [tree.id, tree]));
    return starredIds
      .map((id) => byId.get(id))
      .filter((tree): tree is ResearchTreeSummary => Boolean(tree));
  }, [starredIds, trees]);
  const workspaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const folder of researchFolders) {
      map.set(folder.id, folder.nameOverride || folder.name);
    }
    return map;
  }, [researchFolders]);

  const filterCounts = useMemo(
    () =>
      researchFeedFilterCounts(
        trees,
        archivedTrees,
        pinnedSet,
        searchQuery,
        workspaceNameById,
      ),
    [archivedTrees, pinnedSet, searchQuery, trees, workspaceNameById],
  );

  const filteredItems = useMemo(
    () =>
      filterResearchFeedTrees(
        trees,
        archivedTrees,
        pinnedSet,
        filter,
        searchQuery,
        workspaceNameById,
      ),
    [archivedTrees, filter, pinnedSet, searchQuery, trees, workspaceNameById],
  );

  const dayGroups = useMemo(
    () => groupResearchFeedByDay(filteredItems),
    [filteredItems],
  );

  const flatItems = useMemo(
    () => dayGroups.flatMap((group) => group.items),
    [dayGroups],
  );

  const menuTree = useMemo(
    () =>
      menuTreeId
        ? [...trees, ...archivedTrees].find((tree) => tree.id === menuTreeId) ?? null
        : null,
    [archivedTrees, menuTreeId, trees],
  );

  const closeMenu = useCallback((restoreFocus = true) => {
    setMenuTreeId(null);
    if (restoreFocus && menuTriggerRef.current?.isConnected) {
      menuTriggerRef.current.focus();
    }
  }, []);

  const menuPosition = useAnchoredPopover({
    open: Boolean(menuTree),
    onClose: () => closeMenu(false),
    triggerRef: menuTriggerRef,
    popoverRef: menuRef,
    preferredWidth: 196,
    align: "end",
  });

  useEffect(() => {
    setFocusedIndex(-1);
  }, [filter, searchQuery, workspaceScope]);

  useEffect(() => {
    if (!visible) {
      setMenuTreeId(null);
      setRenamingTree(null);
      if (!removingTreeId) {
        setDeletingTree(null);
      }
    }
  }, [removingTreeId, visible]);

  useEffect(() => {
    setFocusedIndex((current) =>
      current >= flatItems.length ? flatItems.length - 1 : current,
    );
  }, [flatItems.length]);

  useEffect(() => {
    if (renamingTree) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingTree]);

  useEffect(() => {
    if (!visible || renamingTree || deletingTree || menuTree) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      if (
        document.querySelector(
          '[role="dialog"], [role="menu"], [role="listbox"], .modal-backdrop, .popover-surface',
        )
      ) {
        return;
      }
      if (event.key === "j" || event.key === "ArrowDown") {
        if (flatItems.length === 0) return;
        event.preventDefault();
        setFocusedIndex((current) =>
          nextResearchFeedFocusIndex(current, flatItems.length, "next"),
        );
        keyboardNavTickRef.current += 1;
        setKeyboardNavTick(keyboardNavTickRef.current);
      } else if (event.key === "k" || event.key === "ArrowUp") {
        if (flatItems.length === 0) return;
        event.preventDefault();
        setFocusedIndex((current) =>
          nextResearchFeedFocusIndex(current, flatItems.length, "prev"),
        );
        keyboardNavTickRef.current += 1;
        setKeyboardNavTick(keyboardNavTickRef.current);
      } else if (event.key === "Enter" && focusedIndex >= 0 && flatItems[focusedIndex]) {
        const target = event.target instanceof Element ? event.target : null;
        if (
          target?.closest(
            'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="option"], .research-feed-item',
          )
        ) {
          return;
        }
        event.preventDefault();
        onSelectTree(flatItems[focusedIndex].id);
      } else if (event.key === "Escape" && focusedIndex >= 0) {
        event.preventDefault();
        setFocusedIndex(-1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [deletingTree, flatItems, focusedIndex, menuTree, onSelectTree, renamingTree, visible]);

  useEffect(() => {
    if (
      keyboardNavTick === 0 ||
      focusedIndex < 0 ||
      !visible ||
      menuTree ||
      renamingTree ||
      deletingTree
    ) {
      return;
    }
    const focused = feedScrollRef.current?.querySelector<HTMLElement>(
      ".research-feed-item.is-keyboard-focus",
    );
    if (!focused) return;
    focused.scrollIntoView({ block: "nearest" });
    if (document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }, [deletingTree, focusedIndex, keyboardNavTick, menuTree, renamingTree, visible]);

  function openItemMenu(
    event: ReactMouseEvent<HTMLButtonElement>,
    tree: ResearchTreeSummary,
  ) {
    event.stopPropagation();
    if (menuTreeId === tree.id) {
      closeMenu();
      return;
    }
    menuTriggerRef.current = event.currentTarget;
    setMenuTreeId(tree.id);
  }

  let runningFlatIndex = 0;

  return (
    <div className="research-workspace research-feed-workspace" hidden={!visible}>
      <div ref={feedScrollRef} className="research-feed-scroll">
        <div className="research-feed-column">
          <div className="research-feed-composer-wrap">
            <NewResearchDialog
              open
              inline
              visible={visible}
              adapters={adapters}
              requireCmdEnterToSend={requireCmdEnterToSend}
              workspaceId={workspaceScope}
              onOpenAgentSettings={onOpenAgentSettings}
              onClose={() => undefined}
              onCreate={onCreateResearch}
            />
          </div>

          {/* Wide layouts place the rail beside the stream, in the column
              pages use for follow-ups. Narrow layouts turn the rail into a
              filter row above the stream and hide the pins. */}
          <aside className="research-feed-rail" aria-label="Research filters">
            <div className="research-feed-toolbar">
            <div
              className="research-feed-filters"
              role="tablist"
              aria-label="Filter research"
              onKeyDown={(event) => {
                if (
                  event.metaKey ||
                  event.ctrlKey ||
                  event.altKey ||
                  event.shiftKey ||
                  !filterKeyStep(event.key, event.currentTarget)
                ) {
                  return;
                }
                event.preventDefault();
                const currentIndex = FILTER_DEFS.findIndex((def) => def.id === filter);
                const step = filterKeyStep(event.key, event.currentTarget);
                const nextIndex =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? FILTER_DEFS.length - 1
                      : (currentIndex + (step === "next" ? 1 : -1) + FILTER_DEFS.length) %
                        FILTER_DEFS.length;
                setFilter(FILTER_DEFS[nextIndex].id);
                const tabs =
                  event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']");
                tabs[nextIndex]?.focus();
              }}
            >
              {FILTER_DEFS.map((def) => (
                <button
                  key={def.id}
                  type="button"
                  role="tab"
                  tabIndex={filter === def.id ? 0 : -1}
                  aria-selected={filter === def.id}
                  className={`research-feed-filter-pill${filter === def.id ? " is-active" : ""}`}
                  onClick={() => setFilter(def.id)}
                >
                  <span>{def.label}</span>
                  <span className="research-feed-filter-count">{filterCounts[def.id]}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="research-feed-filter-pill"
              onClick={onOpenJournal}
            >
              <span>Activity</span>
            </button>
            </div>
            {pinnedTrees.length > 0 ? (
              <section className="research-feed-pins" aria-labelledby="research-feed-pins-heading">
                <h2 id="research-feed-pins-heading" className="research-feed-rail-heading">
                  Pinned
                </h2>
                <ul>
                  {pinnedTrees.slice(0, MAX_RAIL_PINS).map((tree) => (
                    <li key={tree.id}>
                      <button
                        type="button"
                        className="research-feed-pin"
                        title={researchFeedDisplayQuestion(tree)}
                        onClick={() => onSelectTree(tree.id)}
                      >
                        {tree.title.trim() || researchFeedDisplayQuestion(tree)}
                      </button>
                    </li>
                  ))}
                </ul>
                {pinnedTrees.length > MAX_RAIL_PINS ? (
                  <button
                    type="button"
                    className="research-feed-pin is-more"
                    onClick={() => setFilter("pinned")}
                  >
                    {`All ${pinnedTrees.length} pinned`}
                  </button>
                ) : null}
              </section>
            ) : null}
          </aside>

          <div className="research-feed-stream">

          {dayGroups.length === 0 ? (
            <div className="research-feed-empty">
              {searchQuery.trim()
                ? "No matching questions"
                : filter === "pinned"
                  ? "No pinned questions"
                  : filter === "unread"
                    ? "No unread questions"
                    : filter === "documents"
                      ? "No documents yet"
                      : filter === "archived"
                        ? "No archived questions"
                        : "Ask a question above to start researching"}
            </div>
          ) : (
            <div
              className="research-feed-groups"
              onBlur={(event) => {
                if (menuTree || renamingTree || deletingTree) {
                  return;
                }
                const nextTarget = event.relatedTarget as Node | null;
                if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
                  setFocusedIndex(-1);
                }
              }}
            >
              {dayGroups.map((group) => (
                <section key={group.dayKey} className="research-feed-day-group">
                  <div className="research-feed-day-label">{group.label}</div>
                  <div className="research-feed-list">
                    {group.items.map((tree) => {
                      const itemIndex = runningFlatIndex++;
                      const isArchived = Boolean(tree.archivedAt);
                      const workspaceName = workspaceNameById.get(tree.workspaceId);
                      const question = researchFeedDisplayQuestion(tree);
                      const preview = tree.responsePreview?.trim() || null;

                      return (
                        <article
                          key={tree.id}
                          className={`research-feed-item${
                            focusedIndex === itemIndex ? " is-keyboard-focus" : ""
                          }${isArchived ? " is-archived" : ""}${
                            menuTreeId === tree.id ? " has-open-menu" : ""
                          }`}
                          tabIndex={0}
                          onFocus={(event) => {
                            if (event.target === event.currentTarget) {
                              setFocusedIndex(itemIndex);
                            }
                          }}
                          onClick={() => onSelectTree(tree.id)}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) {
                              return;
                            }
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onSelectTree(tree.id);
                            }
                          }}
                        >
                          {/* The status marker hangs in the gutter so the
                              question stays on the spine. */}
                          <span className="research-feed-item-status">
                            {tree.runningCount > 0 ? (
                              <span
                                className="research-inline-spinner"
                                role="status"
                                aria-label="Running"
                              >
                                <LoaderCircle size={12} aria-hidden="true" />
                              </span>
                            ) : null}
                            {tree.hasUnseenFailure ? (
                              <span
                                className="research-feed-status-dot is-failed"
                                role="img"
                                title="Failed"
                                aria-label="Failed"
                              />
                            ) : tree.hasUnseenUpdate ? (
                              <span
                                className="research-feed-status-dot is-unseen"
                                role="img"
                                title="Unread"
                                aria-label="Unread"
                              />
                            ) : null}
                          </span>
                          <div className="research-feed-item-actions">
                            <Button
                              variant="icon"
                              className="research-feed-action-btn"
                              title="More options"
                              aria-label="More options"
                              aria-haspopup="menu"
                              aria-expanded={menuTreeId === tree.id}
                              onClick={(event) => openItemMenu(event, tree)}
                            >
                              <MoreHorizontal size={13} aria-hidden="true" />
                            </Button>
                          </div>

                          <div className="research-feed-question-row">
                            {tree.kind === "document" ? (
                              <FileText
                                size={14}
                                className="research-feed-question-icon"
                                aria-hidden="true"
                              />
                            ) : tree.kind === "conversation" ? (
                              <Terminal
                                size={14}
                                className="research-feed-question-icon"
                                aria-hidden="true"
                              />
                            ) : null}
                            <h2 className="research-feed-question">{question}</h2>
                          </div>

                          {preview ? (
                            <TranscriptMarkdown
                              text={preview}
                              className="research-feed-preview"
                              imageBehavior="open"
                              inline
                            />
                          ) : null}

                          <div className="research-feed-item-meta">
                            <ResearchModelLabel
                              kind={tree.kind}
                              adapter={tree.adapter}
                              model={tree.model}
                              iconFor={adapterIconFor}
                            />
                            {workspaceName ? (
                              <span className="research-feed-workspace-tag" title={workspaceName}>
                                {workspaceName}
                              </span>
                            ) : null}
                            {tree.kind === "conversation" ? (
                              <span className="research-feed-kind-pill">From terminal</span>
                            ) : null}
                            <span className="research-feed-time">
                              {formatResearchRelativeTime(researchFeedTimestamp(tree))}
                            </span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
          </div>
        </div>
      </div>

      {visible && menuTree ? (
        <PopoverPortal>
          <Menu
            ref={menuRef}
            className="research-feed-item-menu"
            aria-label="Research item actions"
            style={menuPosition ?? { left: -9999, top: -9999 }}
          >
            {!menuTree.archivedAt ? (
              <MenuItem
                onClick={() => {
                  const id = menuTree.id;
                  closeMenu();
                  onTogglePin(id);
                }}
              >
                <Pin size={13} aria-hidden="true" />
                <span>{pinnedSet.has(menuTree.id) ? "Unpin" : "Pin"}</span>
              </MenuItem>
            ) : null}
            {menuTree.linkedPaneId ? (
              <MenuItem
                onClick={() => {
                  const paneId = menuTree.linkedPaneId!;
                  closeMenu();
                  onOpenLinkedPane(paneId);
                }}
              >
                <Terminal size={13} aria-hidden="true" />
                <span>Open terminal</span>
              </MenuItem>
            ) : null}
            <MenuItem
              onClick={() => {
                const target = menuTree;
                closeMenu();
                setRenameDraft(target.title);
                setRenamingTree(target);
              }}
            >
              <Pencil size={13} aria-hidden="true" />
              <span>Rename</span>
            </MenuItem>
            {menuTree.kind === "run" ? (
              <MenuItem
                onClick={() => {
                  const id = menuTree.id;
                  closeMenu();
                  void onRegenerateTitle(id);
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>Regenerate title</span>
              </MenuItem>
            ) : null}
            {menuTree.archivedAt ? (
              <MenuItem
                onClick={() => {
                  const id = menuTree.id;
                  closeMenu();
                  void onRestoreTree(id);
                }}
              >
                <ArchiveRestore size={13} aria-hidden="true" />
                <span>Restore</span>
              </MenuItem>
            ) : (
              <MenuItem
                onClick={() => {
                  const id = menuTree.id;
                  closeMenu();
                  void onArchiveTree(id);
                }}
              >
                <Archive size={13} aria-hidden="true" />
                <span>Archive</span>
              </MenuItem>
            )}
            <MenuItem
              tone="danger"
              disabled={menuTree.runningCount > 0}
              onClick={() => {
                const target = menuTree;
                closeMenu();
                setTreeRemovalError(null);
                setDeletingTree(target);
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>Delete</span>
            </MenuItem>
          </Menu>
        </PopoverPortal>
      ) : null}

      {visible && renamingTree ? (
        <DialogRoot onDismiss={() => setRenamingTree(null)}>
          <DialogForm
            aria-labelledby="research-feed-rename-title"
            onSubmit={(event) => {
              event.preventDefault();
              const nextTitle = renameDraft.trim();
              if (!nextTitle) return;
              const id = renamingTree.id;
              setRenamingTree(null);
              void onRenameTree(id, nextTitle);
            }}
          >
            <DialogTitle id="research-feed-rename-title">Rename title</DialogTitle>
            <Input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.currentTarget.value)}
              aria-label="Research title"
            />
            <DialogActions>
              <Button onClick={() => setRenamingTree(null)}>Cancel</Button>
              <Button type="submit" tone="primary" disabled={!renameDraft.trim()}>
                Rename
              </Button>
            </DialogActions>
          </DialogForm>
        </DialogRoot>
      ) : null}

      {visible && deletingTree ? (
        <DialogRoot
          onDismiss={() => {
            if (!removingTreeId) setDeletingTree(null);
          }}
          dismissDisabled={Boolean(removingTreeId)}
        >
          <Dialog aria-labelledby="research-feed-delete-title">
            <DialogTitle id="research-feed-delete-title">Delete research?</DialogTitle>
            <p className="confirm-dialog-message">
              “{researchFeedDisplayQuestion(deletingTree)}” and all its follow-ups will be
              permanently removed.
            </p>
            {treeRemovalError ? (
              <p className="confirm-dialog-error" role="alert">
                {treeRemovalError}
              </p>
            ) : null}
            <DialogActions>
              <Button
                disabled={Boolean(removingTreeId)}
                onClick={() => setDeletingTree(null)}
              >
                Cancel
              </Button>
              <Button
                tone="danger"
                disabled={Boolean(removingTreeId)}
                onClick={() => {
                  const id = deletingTree.id;
                  setRemovingTreeId(id);
                  setTreeRemovalError(null);
                  void onRemoveTree(id)
                    .then(() => {
                      setDeletingTree(null);
                    })
                    .catch((err) => {
                      setTreeRemovalError(err instanceof Error ? err.message : String(err));
                    })
                    .finally(() => {
                      setRemovingTreeId(null);
                    });
                }}
              >
                {removingTreeId ? "Deleting…" : "Delete"}
              </Button>
            </DialogActions>
          </Dialog>
        </DialogRoot>
      ) : null}
    </div>
  );
}
