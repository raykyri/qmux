import type {
  WorktreeCreateAction,
  WorktreeCreateDialogState,
  RepositoryBrowserState,
} from "../../components/repositoryDialogs.types";
import { unknownErrorMessage } from "../../lib/errors";
import { useRef, useState } from "react";
import type { RefObject, SetStateAction } from "react";
import type { TerminalPaneHandle } from "../../components/TerminalPane";
import { repositoryWorktreeName } from "../../lib/appHelpers";
import {
  openPaneWorktree,
  openRepositoryBranch,
  openRepositoryWorktree,
  paneRepositoryInventory,
  suggestPaneWorktreeName,
} from "../../lib/api";
import type { InitialPaneSize, MessageAnchor, PaneInfo, RepositoryBranch } from "../../types";

type WorktreesOptions = {
  terminalPaneRefs: RefObject<Map<string, TerminalPaneHandle>>;
  panesRef: RefObject<PaneInfo[]>;
  setLastActiveGroupId: (id: string | null) => void;
  setPanesPreservingRecoveredDismissals: (update: SetStateAction<PaneInfo[]>) => void;
  setActivePaneId: (next: SetStateAction<string | null>) => void;
  setError: (message: string | null) => void;
  setPaneContextMenu: (menu: null) => void;
  placePaneAfterOptimistically: (pane: PaneInfo, siblingPaneId: string | null, persistPlacement?: boolean) => PaneInfo[];
  refreshGroups: () => Promise<void>;
  estimateInitialPaneSize: (willShowTurnPane: boolean) => InitialPaneSize;
  forkPane: (pane: PaneInfo, options: {
    useWorktree: boolean;
    worktreeName?: string;
    prompt?: string;
    anchor?: MessageAnchor;
    onError?: (message: string) => void;
  }) => Promise<boolean>;
};

export function useWorktrees({
  terminalPaneRefs, panesRef, setLastActiveGroupId, setPanesPreservingRecoveredDismissals,
  setActivePaneId, setError, setPaneContextMenu, placePaneAfterOptimistically, refreshGroups,
  estimateInitialPaneSize, forkPane,
}: WorktreesOptions) {
  const [worktreeCreateDialog, setWorktreeCreateDialog] =
    useState<WorktreeCreateDialogState | null>(null);
  const [repositoryBrowser, setRepositoryBrowser] = useState<RepositoryBrowserState | null>(null);
  const worktreeDialogResolveRef = useRef<((created: boolean) => void) | null>(null);
  const worktreeDialogRequestIdRef = useRef(0);

  function dismissWorktreeCreateDialog(created: boolean) {
    setWorktreeCreateDialog(null);
    const resolve = worktreeDialogResolveRef.current;
    worktreeDialogResolveRef.current = null;
    resolve?.(created);
  }

  async function openWorktreeDialog(
    pane: PaneInfo,
    action: WorktreeCreateAction,
  ): Promise<boolean> {
    setError(null);
    setPaneContextMenu(null);
    try {
      const name = await suggestPaneWorktreeName(pane.id);
      const requestId = ++worktreeDialogRequestIdRef.current;
      worktreeDialogResolveRef.current?.(false);
      const result = new Promise<boolean>((resolve) => {
        worktreeDialogResolveRef.current = resolve;
        setWorktreeCreateDialog({
          pane,
          action,
          name,
          suggestedName: name,
          creating: false,
          error: null,
          inventory: null,
          inventoryLoading: action.kind === "open",
          inventoryError: null,
          startRef: null,
          requestId,
        });
      });
      if (action.kind === "open") {
        void paneRepositoryInventory(pane.id)
          .then((inventory) => {
            setWorktreeCreateDialog((current) =>
              current?.requestId === requestId
                ? { ...current, inventory, inventoryLoading: false }
                : current,
            );
          })
          .catch((err) => {
            setWorktreeCreateDialog((current) =>
              current?.requestId === requestId
                ? {
                    ...current,
                    inventoryLoading: false,
                    inventoryError: unknownErrorMessage(err),
                  }
                : current,
            );
          });
      }
      return await result;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async function openWorktreeFromPane(pane: PaneInfo) {
    await openWorktreeDialog(pane, { kind: "open" });
  }

  function forkPaneInWorktree(
    pane: PaneInfo,
    options?: { prompt?: string; anchor?: MessageAnchor },
  ): Promise<boolean> {
    return openWorktreeDialog(pane, { kind: "fork", ...options });
  }

  async function createWorktreeFromDialog() {
    const dialog = worktreeCreateDialog;
    if (!dialog || dialog.creating || !dialog.name.trim()) {
      return;
    }
    setWorktreeCreateDialog({ ...dialog, creating: true, error: null });
    if (dialog.action.kind === "fork") {
      const forked = await forkPane(dialog.pane, {
        useWorktree: true,
        worktreeName: dialog.name.trim(),
        prompt: dialog.action.prompt,
        anchor: dialog.action.anchor,
        onError: (message) => {
          setWorktreeCreateDialog((current) =>
            current && current.pane.id === dialog.pane.id
              ? { ...current, creating: false, error: message }
              : current,
          );
        },
      });
      if (forked) {
        dismissWorktreeCreateDialog(true);
      } else {
        setWorktreeCreateDialog((current) =>
          current?.requestId === dialog.requestId ? { ...current, creating: false } : current,
        );
      }
      return;
    }

    const selectedBranch = dialog.startRef
      ? dialog.inventory?.branches.find((branch) => branch.fullRef === dialog.startRef)
      : undefined;
    if (
      selectedBranch?.checkedOutPath &&
      focusRepositoryPane(dialog.pane.groupId, selectedBranch.checkedOutPath)
    ) {
      dismissWorktreeCreateDialog(true);
      return;
    }

    let created: PaneInfo;
    try {
      created = dialog.startRef
        ? await openRepositoryBranch(
            dialog.pane.id,
            dialog.startRef,
            dialog.name.trim(),
            estimateInitialPaneSize(false),
          )
        : await openPaneWorktree(
            dialog.pane.id,
            dialog.name.trim(),
            estimateInitialPaneSize(false),
          );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setWorktreeCreateDialog((current) =>
        current && current.pane.id === dialog.pane.id
          ? { ...current, creating: false, error: message }
          : current,
      );
      return;
    }

    const orderedPanes = placePaneAfterOptimistically(created, dialog.pane.id);
    setPanesPreservingRecoveredDismissals(orderedPanes);
    setActivePaneId(created.id);
    setLastActiveGroupId(created.groupId);
    dismissWorktreeCreateDialog(true);
    try {
      await refreshGroups();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    requestAnimationFrame(() => {
      terminalPaneRefs.current.get(created.id)?.focus();
    });
  }

  async function showRepositoryBrowser(pane: PaneInfo) {
    setPaneContextMenu(null);
    setError(null);
    setRepositoryBrowser({ pane, inventory: null, error: null, opening: null, names: {} });
    try {
      const inventory = await paneRepositoryInventory(pane.id);
      const names = Object.fromEntries(
        inventory.branches.map((branch) => [branch.fullRef, repositoryWorktreeName(branch)]),
      );
      setRepositoryBrowser((current) =>
        current?.pane.id === pane.id ? { ...current, inventory, names } : current,
      );
    } catch (err) {
      const message = unknownErrorMessage(err);
      setRepositoryBrowser((current) =>
        current?.pane.id === pane.id ? { ...current, error: message } : current,
      );
    }
  }

  function focusRepositoryPane(groupId: string, path: string): boolean {
    const existing = panesRef.current.find(
      (pane) =>
        pane.groupId === groupId &&
        (pane.activeWorkspace?.gitRoot === path || pane.cwd === path),
    );
    if (!existing) return false;
    setRepositoryBrowser(null);
    setActivePaneId(existing.id);
    setLastActiveGroupId(existing.groupId);
    requestAnimationFrame(() => terminalPaneRefs.current.get(existing.id)?.focus());
    return true;
  }

  async function adoptRepositoryPane(source: PaneInfo, created: PaneInfo) {
    const orderedPanes = placePaneAfterOptimistically(created, source.id);
    setPanesPreservingRecoveredDismissals(orderedPanes);
    setRepositoryBrowser(null);
    setActivePaneId(created.id);
    setLastActiveGroupId(created.groupId);
    try {
      await refreshGroups();
    } catch (err) {
      setError(unknownErrorMessage(err));
    }
    requestAnimationFrame(() => terminalPaneRefs.current.get(created.id)?.focus());
  }

  async function openInventoryWorktree(path: string) {
    const browser = repositoryBrowser;
    if (!browser || browser.opening || focusRepositoryPane(browser.pane.groupId, path)) return;
    setRepositoryBrowser({ ...browser, opening: path, error: null });
    try {
      const pane = await openRepositoryWorktree(
        browser.pane.id,
        path,
        estimateInitialPaneSize(false),
      );
      await adoptRepositoryPane(browser.pane, pane);
    } catch (err) {
      setRepositoryBrowser((current) =>
        current?.pane.id === browser.pane.id
          ? { ...current, opening: null, error: unknownErrorMessage(err) }
          : current,
      );
    }
  }

  async function openInventoryBranch(branch: RepositoryBranch) {
    const browser = repositoryBrowser;
    if (!browser || browser.opening) return;
    if (branch.checkedOutPath) {
      await openInventoryWorktree(branch.checkedOutPath);
      return;
    }
    const name = browser.names[branch.fullRef]?.trim();
    if (!name) return;
    setRepositoryBrowser({ ...browser, opening: branch.fullRef, error: null });
    try {
      const pane = await openRepositoryBranch(
        browser.pane.id,
        branch.fullRef,
        name,
        estimateInitialPaneSize(false),
      );
      await adoptRepositoryPane(browser.pane, pane);
    } catch (err) {
      setRepositoryBrowser((current) =>
        current?.pane.id === browser.pane.id
          ? { ...current, opening: null, error: unknownErrorMessage(err) }
          : current,
      );
    }
  }

  return {
    worktreeCreateDialog, setWorktreeCreateDialog, repositoryBrowser, setRepositoryBrowser,
    dismissWorktreeCreateDialog, openWorktreeFromPane, forkPaneInWorktree,
    createWorktreeFromDialog, showRepositoryBrowser, openInventoryWorktree, openInventoryBranch,
  };
}
