import { Button } from "../../../components/ui";
import { claudeBadgeStatus } from "../../../lib/claudeActivity";
import { REMOTE_HOOK_RESTART_MESSAGE } from "../../../lib/remoteConnection";
import { programActivity } from "../../../lib/programStatus";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { FolderGit2, PictureInPicture2, X } from "lucide-react";
import {
  agentDisplayBranch,
  agentDisplayCheckoutRoot,
  agentDisplayDirectory,
  agentDisplayWorktreeRoot,
  paneBranchLocationLabel,
} from "../../../lib/appHelpers";
import { agentTabStatusDotClass } from "../../../lib/composerActions";
import type { PaneDropTarget } from "../../../appTypes";
import { paneSplitForPane } from "../../../lib/paneSplits";
import type { AppSettings } from "../../../lib/settings";
import type { AgentInfo, GroupInfo, PaneInfo, PaneSplitInfo, ProgramStatusRecord } from "../../../types";

type PaneTabActions = {
  acknowledgeAgentStatus: (agentId: string, includeFailed?: boolean) => Promise<void>;
  dismissProgramStatus: (paneId: string, report: ProgramStatusRecord) => void;
  clearAgentWorkingIndicator: (agentId: string) => Promise<void>;
  handlePaneTabPointerDown: (event: ReactPointerEvent<HTMLDivElement>, paneId: string) => void;
  handlePaneTabPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePaneTabPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePaneTabPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePaneTabClick: (paneId: string) => void;
  handlePaneTabDoubleClick: (pane: PaneInfo) => void;
  openPaneContextMenu: (event: ReactMouseEvent, pane: PaneInfo) => void;
  requestClosePane: (paneToClose: PaneInfo, options?: { confirmAlways?: boolean; }) => Promise<void>;
  handlePaneTabClosePointerDown: (event: ReactPointerEvent<HTMLElement>, pane: PaneInfo) => void;
  handlePaneTabCloseClick: (event: ReactMouseEvent<HTMLElement>, pane: PaneInfo) => void;
};

type PaneTabRowProps = {
  allowDrag?: boolean;
  pane: PaneInfo;
  index: number;
  groupPanes: PaneInfo[];
  paneGroup: GroupInfo;
  rootStatus: ProgramStatusRecord | undefined;
  paneDisplayTitle: string;
  paneTitleIsUserSet: boolean;
  paneStatus: string | null;
  hasQueuedTurns: boolean;
  paneTopQueueWaitsOnOtherPane: boolean;
  browserOpen: boolean;
  inActiveSplit: boolean;
  selected: boolean;
  waitTargetHoverAgentId: string | null;
  shortcutIndex: number;
  actions: PaneTabActions;
  settings: Pick<AppSettings, "codeMode" | "showTabDirectories">;
  paneSplits: PaneSplitInfo[];
  paneById: Map<string, PaneInfo>;
  agentByPaneId: Map<string, AgentInfo>;
  formatPaneDir: (rawPath: string) => string;
  shortcutHintsShown: boolean;
  draggingPaneId: string | null;
  paneDropTarget: PaneDropTarget | null;
};

export function PaneTabRow({
  allowDrag = true, pane, index, groupPanes, paneGroup, rootStatus, paneDisplayTitle, paneTitleIsUserSet,
  paneStatus, hasQueuedTurns, paneTopQueueWaitsOnOtherPane, browserOpen, inActiveSplit,
  selected, waitTargetHoverAgentId, shortcutIndex, actions, settings, paneSplits, paneById,
  agentByPaneId, formatPaneDir, shortcutHintsShown, draggingPaneId, paneDropTarget,
}: PaneTabRowProps) {
  const groupId = paneGroup.id;
  const {
    acknowledgeAgentStatus, clearAgentWorkingIndicator, dismissProgramStatus, handlePaneTabPointerDown,
    handlePaneTabPointerMove, handlePaneTabPointerUp, handlePaneTabPointerCancel,
    handlePaneTabClick, handlePaneTabDoubleClick, openPaneContextMenu, requestClosePane,
    handlePaneTabClosePointerDown, handlePaneTabCloseClick,
  } = actions;
  const paneAgent = agentByPaneId.get(pane.id);
  const badge = claudeBadgeStatus(paneAgent, rootStatus);
  const displayStatus = badge ?? (rootStatus ? programActivity(rootStatus) : paneAgent?.status);
  const dismissProgram = allowDrag && !badge && rootStatus && rootStatus.state !== "idle" && paneStatus
    ? () => dismissProgramStatus(pane.id, rootStatus)
    : undefined;
  const clearIndicator = dismissProgram ?? (
    allowDrag && !badge && !rootStatus && (paneAgent?.status === "running" || paneAgent?.status === "starting")
      ? () => void clearAgentWorkingIndicator(paneAgent.id)
      : undefined
  );
  const dismissBadge = dismissProgram ?? (
    !rootStatus && paneAgent?.status === "failed"
      ? () => void acknowledgeAgentStatus(paneAgent.id, true)
      : undefined
  );
  const dismissLabel = dismissProgram ? `Dismiss ${paneStatus}` : "Dismiss failed status";
  const clearLabel = dismissProgram ? dismissLabel : "Clear working status";
  const paneDotClass = agentTabStatusDotClass(displayStatus, paneTopQueueWaitsOnOtherPane);
  const restartAgent = pane.remoteConnection?.hookRestartRequired && pane.remoteConnection.sessionExists !== false;
  const showRestoredBadge = pane.recovered && !pane.remoteSession;
  const showBrowserBadge = !showRestoredBadge && browserOpen;
  const paneStatusQueueClass =
    paneAgent &&
    ((!rootStatus && displayStatus === "running") || displayStatus === "idle") &&
    hasQueuedTurns
      ? paneTopQueueWaitsOnOtherPane
        ? " pane-tab-status-waiting"
        : " pane-tab-status-queued"
      : "";
  const paneSplit = paneSplitForPane(paneSplits, pane.id);
  // Every split keeps a bracket in the sidebar so its membership remains legible
  // after focus moves elsewhere. The active split additionally renders as one
  // connected card. Members are contiguous within their group, so neighbouring
  // split ids identify the bracket's top and bottom caps.
  const previousPaneSplit = paneSplitForPane(paneSplits, groupPanes[index - 1]?.id);
  const nextPaneSplit = paneSplitForPane(paneSplits, groupPanes[index + 1]?.id);
  const isSplitFirst = Boolean(paneSplit) && previousPaneSplit?.id !== paneSplit?.id;
  const isSplitLast = Boolean(paneSplit) && nextPaneSplit?.id !== paneSplit?.id;
  const paneDir = agentDisplayDirectory(paneAgent, pane.cwd);
  const splitMembersShareDir = Boolean(
    paneSplit &&
      paneSplit.paneIds.length > 1 &&
      paneSplit.paneIds.every((paneId) => {
        const splitPane = paneById.get(paneId);
        if (!splitPane) {
          return false;
        }
        const splitPaneAgent = agentByPaneId.get(paneId);
        return agentDisplayDirectory(splitPaneAgent, splitPane.cwd) === paneDir;
      }),
  );
  const hidePaneDir =
    splitMembersShareDir && paneSplit?.paneIds[paneSplit.paneIds.length - 1] !== pane.id;
  // Shell tabs carry their own backend-resolved workspace observation; agent
  // tabs keep using their transcript-tailed live workspace (with the launch
  // worktree as fallback before the first observation lands).
  const paneShellWorkspace = paneAgent ? null : (pane.activeWorkspace ?? null);
  const paneBranch =
    agentDisplayBranch(paneAgent) ?? (paneShellWorkspace?.branch ?? null);
  const rootShell = groupPanes.find((candidate) => candidate.kind === "shell") ?? groupPanes[0];
  const paneBranchLocationName =
    paneGroup?.scope === "terminal"
      ? paneBranchLocationLabel(
          pane,
          paneAgent,
          rootShell,
          rootShell ? agentByPaneId.get(rootShell.id) : undefined,
          paneGroup.dir,
        )
      : null;
  const paneWorktreeRoot =
    agentDisplayWorktreeRoot(paneAgent) ??
    (paneShellWorkspace?.kind === "linkedWorktree"
      ? (paneShellWorkspace.gitRoot ?? null)
      : null);
  const paneCheckoutRoot = paneAgent
    ? agentDisplayCheckoutRoot(paneAgent)
    : (paneShellWorkspace?.gitRoot ?? null);
  // Name comes from the root alone so a detached-HEAD worktree still badges
  // (with just the directory name) instead of silently hiding the indicator.
  const paneWorktreeName = paneWorktreeRoot
    ? (paneWorktreeRoot.split("/").filter(Boolean).pop() ?? null)
    : null;
  const showPaneWorktreeBadge = Boolean(paneWorktreeName && !paneBranchLocationName);
  const hasGitMeta = Boolean(paneBranch || paneWorktreeName);
  const paneGitMetaTitle = [
    paneBranchLocationName ? paneCheckoutRoot : null,
    paneBranch,
    showPaneWorktreeBadge ? paneWorktreeRoot : null,
  ]
    .filter(Boolean)
    .join(" ");
  const dropGap =
    allowDrag && paneDropTarget?.kind === "gap" && paneDropTarget.groupId === groupId
      ? paneDropTarget.index
      : null;
  const isDraggingRow = allowDrag && draggingPaneId === pane.id;
  const className = [
    "pane-tab-row",
    selected ? "is-selected" : "",
    paneSplit ? "is-split-member" : "",
    inActiveSplit ? "is-split-active" : "",
    isSplitFirst ? "is-split-first" : "",
    isSplitLast ? "is-split-last" : "",
    paneAgent?.id === waitTargetHoverAgentId ? "is-wait-target-preview" : "",
    clearIndicator ? "has-clearable-status" : "",
    isDraggingRow ? "is-dragging" : "",
    dropGap === index ? "is-drop-before" : "",
    dropGap === groupPanes.length && index === groupPanes.length - 1 ? "is-drop-after" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={className}
      data-pane-id={pane.id}
      data-group-id={groupId}
      data-pane-drag-disabled={allowDrag ? undefined : "true"}
      onContextMenu={
        allowDrag
          ? (event) => openPaneContextMenu(event, pane)
          : (event) => event.preventDefault()
      }
      onPointerDown={allowDrag ? (event) => handlePaneTabPointerDown(event, pane.id) : undefined}
      onPointerMove={allowDrag ? handlePaneTabPointerMove : undefined}
      onPointerUp={allowDrag ? handlePaneTabPointerUp : undefined}
      onPointerCancel={allowDrag ? handlePaneTabPointerCancel : undefined}
      onClick={() => handlePaneTabClick(pane.id)}
      onDoubleClick={allowDrag ? () => handlePaneTabDoubleClick(pane) : undefined}
    >
      {paneSplit ? <span className="pane-tab-split-bracket" aria-hidden="true" /> : null}
      <button
        type="button"
        className="control-button pane-tab"
        onClick={(event) => {
          event.stopPropagation();
          handlePaneTabClick(pane.id);
        }}
        onDoubleClick={
          allowDrag
            ? (event) => {
                event.stopPropagation();
                handlePaneTabDoubleClick(pane);
              }
            : undefined
        }
      >
        <span
          className={`${paneDotClass}${clearIndicator ? " is-clearable-placeholder" : ""}`}
          aria-hidden="true"
        />
        <span className="pane-tab-content">
          <span className={`pane-tab-title${paneTitleIsUserSet ? " is-user-set" : ""}`}>
            {paneDisplayTitle}
          </span>
          {settings.codeMode && settings.showTabDirectories && paneDir && !hidePaneDir ? (
            <span className="pane-tab-path" title={paneDir}>
              {formatPaneDir(paneDir)}
            </span>
          ) : null}
          {settings.codeMode && hasGitMeta ? (
            <span className="pane-tab-gitmeta" title={paneGitMetaTitle}>
              {paneBranchLocationName ? (
                <span className="pane-tab-gitmeta-location">{paneBranchLocationName}</span>
              ) : null}
              {paneBranchLocationName && paneBranch ? " · " : null}
              {paneBranch ? (
                <span className="pane-tab-gitmeta-branch">{paneBranch}</span>
              ) : null}
              {paneBranch && showPaneWorktreeBadge ? "\u00A0" : null}
              {showPaneWorktreeBadge ? (
                <span className="pane-tab-gitmeta-worktree">
                  <FolderGit2 size={11} aria-hidden="true" className="pane-tab-gitmeta-icon" />
                  {paneWorktreeName}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
        {restartAgent || showRestoredBadge || showBrowserBadge || paneStatus ? (
          <span className="pane-tab-meta">
            {restartAgent ? (
              <small className="pane-tab-status" title={REMOTE_HOOK_RESTART_MESSAGE}>
                Restart agent
              </small>
            ) : showRestoredBadge ? (
              <small className="pane-tab-status" title="Restored after restart">
                Restored
              </small>
            ) : showBrowserBadge ? (
              <small className="pane-tab-status" title="Browser open" aria-label="Browser open">
                <PictureInPicture2 size={14} aria-hidden="true" />
              </small>
            ) : null}
            {paneStatus ? (
              dismissBadge ? (
                <small
                  className="pane-tab-status pane-tab-status-clickable"
                  role="button"
                  tabIndex={0}
                  title={dismissLabel}
                  aria-label={dismissLabel}
                  onPointerDown={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    dismissBadge();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      event.currentTarget.closest("button")?.focus();
                      dismissBadge();
                    }
                  }}
                >
                  {paneStatus}
                </small>
              ) : (
                <small className={`pane-tab-status${paneStatusQueueClass}`}>
                  {paneStatus}
                </small>
              )
            ) : null}
          </span>
        ) : null}
      </button>
      {clearIndicator ? (
        <Button
          className="pane-tab-clear-status pane-tab-dot-button"
          aria-label={`${clearLabel} for ${paneDisplayTitle}`}
          title={clearLabel}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (event.detail === 0) {
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".pane-tab")?.focus();
            }
            clearIndicator();
          }}
        >
          <span
            className={paneDotClass}
            aria-hidden="true"
          />
        </Button>
      ) : null}
      <a
        className="pane-tab-close"
        role="button"
        tabIndex={0}
        aria-label={`Close ${paneDisplayTitle}`}
        title={`Close ${paneDisplayTitle}`}
        onPointerDown={(event) => handlePaneTabClosePointerDown(event, pane)}
        onClick={(event) => handlePaneTabCloseClick(event, pane)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            void requestClosePane(pane, { confirmAlways: true });
          }
        }}
      >
        <X size={13.5} aria-hidden="true" />
      </a>
      {shortcutHintsShown && shortcutIndex >= 0 && shortcutIndex < 9 ? (
        <span className="pane-tab-shortcut-hint" aria-hidden="true">
          ⌘{shortcutIndex + 1}
        </span>
      ) : null}
    </div>
  );
}
