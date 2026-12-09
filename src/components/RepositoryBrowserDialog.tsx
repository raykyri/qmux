import type { Dispatch, SetStateAction } from "react";
import { LoaderCircle, X } from "lucide-react";
import { Button, Dialog, DialogRoot, DialogTitle, Input } from "./ui";
import type { RepositoryBrowserState } from "./repositoryDialogs.types";
import type { RepositoryBranch } from "../types";

type Props = {
  repositoryBrowser: RepositoryBrowserState;
  setRepositoryBrowser: Dispatch<SetStateAction<RepositoryBrowserState | null>>;
  openInventoryWorktree: (path: string) => Promise<void>;
  openInventoryBranch: (branch: RepositoryBranch) => Promise<void>;
  formatPaneDir: (path: string) => string;
};

function branchSubtitle(
  branch: RepositoryBranch,
  formatPaneDir: (path: string) => string,
) {
  if (branch.remote) {
    return "Remote branch";
  }
  if (branch.checkedOutPath) {
    return `Checked out at ${formatPaneDir(branch.checkedOutPath)}`;
  }
  if (branch.upstream) {
    return `Tracks ${branch.upstream.replace(/^refs\/remotes\//, "")}`;
  }
  return "Local branch";
}

function RepositoryBranchList({
  branches,
  opening,
  names,
  formatPaneDir,
  onNameChange,
  onOpen,
}: {
  branches: RepositoryBranch[];
  opening: string | null;
  names: Record<string, string>;
  formatPaneDir: (path: string) => string;
  onNameChange: (fullRef: string, name: string) => void;
  onOpen: (branch: RepositoryBranch) => void;
}) {
  return (
    <div className="repository-browser-list">
      {branches.map((branch) => (
        <div className="repository-browser-row" key={branch.fullRef}>
          <div className="repository-browser-row-copy">
            <strong>{branch.name}</strong>
            <span>{branchSubtitle(branch, formatPaneDir)}</span>
          </div>
          {!branch.checkedOutPath ? (
            <Input
              className="repository-browser-name"
              aria-label={`Worktree name for ${branch.name}`}
              value={names[branch.fullRef] ?? ""}
              disabled={Boolean(opening)}
              maxLength={240}
              spellCheck={false}
              onChange={(event) => onNameChange(branch.fullRef, event.currentTarget.value)}
            />
          ) : null}
          <Button
            className="control-button"
            type="button"
            disabled={
              Boolean(opening) ||
              (!branch.checkedOutPath && !names[branch.fullRef]?.trim())
            }
            onClick={() => void onOpen(branch)}
          >
            {opening === branch.fullRef ? "Opening…" : "Open"}
          </Button>
        </div>
      ))}
    </div>
  );
}

export default function RepositoryBrowserDialog({
  repositoryBrowser,
  setRepositoryBrowser,
  openInventoryWorktree,
  openInventoryBranch,
  formatPaneDir,
}: Props) {
  const branches = repositoryBrowser.inventory?.branches ?? [];
  const localBranches = branches.filter((branch) => !branch.remote);
  const remoteBranches = branches.filter((branch) => branch.remote);
  const branchListProps = {
    opening: repositoryBrowser.opening,
    names: repositoryBrowser.names,
    formatPaneDir,
    onNameChange: (fullRef: string, name: string) => {
      setRepositoryBrowser((current) =>
        current
          ? {
              ...current,
              names: {
                ...current.names,
                [fullRef]: name,
              },
            }
          : current,
      );
    },
    onOpen: openInventoryBranch,
  };
  return (
    <DialogRoot
      onDismiss={() => setRepositoryBrowser(null)}
      dismissDisabled={Boolean(repositoryBrowser.opening)}
    >
      <Dialog
        className="repository-browser-dialog"
        aria-labelledby="repository-browser-title"
      >
        <div className="repository-browser-header">
          <div>
            <DialogTitle id="repository-browser-title">
              Branches and worktrees
            </DialogTitle>
            {repositoryBrowser.inventory ? (
              <p title={repositoryBrowser.inventory.repositoryRoot}>
                {formatPaneDir(repositoryBrowser.inventory.repositoryRoot)}
              </p>
            ) : null}
          </div>
          <Button
            disabled={Boolean(repositoryBrowser.opening)}
            onClick={() => setRepositoryBrowser(null)}
            aria-label="Close branches and worktrees"
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
        {!repositoryBrowser.inventory && !repositoryBrowser.error ? (
          <p className="repository-browser-loading">
            <LoaderCircle
              className="confirm-dialog-action-spinner"
              size={14}
              aria-hidden="true"
            />{" "}
            Loading repository…
          </p>
        ) : null}
        {repositoryBrowser.error ? (
          <p className="confirm-dialog-error" role="alert">
            {repositoryBrowser.error}
          </p>
        ) : null}
        {repositoryBrowser.inventory ? (
          <div className="repository-browser-content">
            <section>
              <h3>Worktrees</h3>
              <div className="repository-browser-list">
                {repositoryBrowser.inventory.worktrees.map((worktree) => (
                  <div className="repository-browser-row" key={worktree.path}>
                    <div className="repository-browser-row-copy">
                      <strong>{worktree.branch ?? "Detached HEAD"}</strong>
                      <span title={worktree.path}>
                        {formatPaneDir(worktree.path)}
                      </span>
                    </div>
                    <Button
                      className="control-button"
                      type="button"
                      disabled={
                        Boolean(repositoryBrowser.opening) || worktree.prunable
                      }
                      onClick={() => void openInventoryWorktree(worktree.path)}
                    >
                      {repositoryBrowser.opening === worktree.path
                        ? "Opening…"
                        : "Open"}
                    </Button>
                  </div>
                ))}
              </div>
            </section>
            {localBranches.length > 0 ? (
              <section>
                <h3>Local branches</h3>
                <RepositoryBranchList branches={localBranches} {...branchListProps} />
              </section>
            ) : null}
            {remoteBranches.length > 0 ? (
              <section>
                <h3>Remote branches</h3>
                <RepositoryBranchList branches={remoteBranches} {...branchListProps} />
              </section>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </DialogRoot>
  );
}
