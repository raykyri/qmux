import { GitBranch } from "lucide-react";
import {
  deriveFallbackBranchTitle,
  formatSideBranchBadgeCount,
  type SideBranch,
} from "../../lib/sideBranches";
import { classNames } from "../ui";

interface SideBranchBadgeDockProps {
  branches: readonly SideBranch[];
  streamingBranchIds: ReadonlySet<string>;
  activeBranchId: string | null;
  onOpenBranch: (branchId: string) => void;
}

export default function SideBranchBadgeDock({
  branches,
  streamingBranchIds,
  activeBranchId,
  onOpenBranch,
}: SideBranchBadgeDockProps) {
  if (branches.length === 0) return null;

  return (
    <div
      className="sb-badge-dock"
      role="group"
      aria-label="Side branches on this turn"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {branches.map((branch, index) => {
        const count = formatSideBranchBadgeCount(branch);
        const streaming = streamingBranchIds.has(branch.id);
        const title = branch.title.trim() || deriveFallbackBranchTitle(index);
        return (
          <button
            key={branch.id}
            type="button"
            className={classNames(
              "sb-pill-badge",
              activeBranchId === branch.id && "is-active",
              streaming && "is-streaming",
            )}
            title={title}
            onClick={(event) => {
              event.stopPropagation();
              onOpenBranch(branch.id);
            }}
          >
            <GitBranch size={11} aria-hidden="true" />
            <span className="sb-pill-title">{title}</span>
            {count ? <span className="sb-pill-count">{count}</span> : null}
            {streaming ? <span className="sb-pill-dot" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
}
