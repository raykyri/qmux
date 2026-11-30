import { GitBranch, Minus, PanelRight } from "lucide-react";
import { useEffect } from "react";
import type { SideBranchStreamState } from "../../hooks/useSideBranches";
import type { GeminiConfigStatus, SideBranch } from "../../lib/sideBranches";
import SideBranchThreadBody from "./SideBranchThreadBody";

interface SideBranchPopupProps {
  branch: SideBranch;
  childBranchesByMessageKey: ReadonlyMap<string, SideBranch[]>;
  streamingBranchIds?: ReadonlySet<string>;
  streamState: SideBranchStreamState | null;
  geminiStatus: GeminiConfigStatus | null;
  quickAskOpen?: boolean;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
  onOpenPortal: () => void;
  onMinimize: () => void;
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
}

export default function SideBranchPopup({
  branch,
  childBranchesByMessageKey,
  streamingBranchIds,
  streamState,
  geminiStatus,
  quickAskOpen = false,
  onGeminiStatusChange,
  onOpenPortal,
  onMinimize,
  onSend,
  onRetry,
  onCancel,
  onForkFromMessage,
  onOpenChildBranch,
  onOpenSettings,
}: SideBranchPopupProps) {
  useEffect(() => {
    if (quickAskOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onMinimize();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onMinimize, quickAskOpen]);

  return (
    <section
      className="sb-popup"
      role="dialog"
      data-native-web-keyboard
      aria-label={`Side branch: ${branch.title}`}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <header className="sb-sheet-header">
        <div className="sb-sheet-title-wrap">
          <GitBranch size={13} aria-hidden="true" />
          <span className="sb-sheet-title">{branch.title}</span>
        </div>
        <div className="sb-sheet-actions">
          <button
            type="button"
            className="sb-icon-btn"
            title="Open as sliding portal"
            aria-label="Open as sliding portal"
            onClick={onOpenPortal}
          >
            <PanelRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sb-icon-btn"
            title="Minimize to badge"
            aria-label="Minimize to badge"
            onClick={onMinimize}
          >
            <Minus size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <SideBranchThreadBody
        branch={branch}
        childBranchesByMessageKey={childBranchesByMessageKey}
        streamingBranchIds={streamingBranchIds}
        streamState={streamState}
        geminiStatus={geminiStatus}
        onGeminiStatusChange={onGeminiStatusChange}
        onSend={onSend}
        onRetry={onRetry}
        onCancel={onCancel}
        onForkFromMessage={onForkFromMessage}
        onOpenChildBranch={onOpenChildBranch}
        onOpenSettings={onOpenSettings}
        autoFocusComposer
      />
    </section>
  );
}
