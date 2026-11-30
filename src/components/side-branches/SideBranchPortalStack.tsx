import { GitBranch, Minimize2, X } from "lucide-react";
import { useEffect } from "react";
import type { SideBranchStreamState } from "../../hooks/useSideBranches";
import type { GeminiConfigStatus, SideBranch } from "../../lib/sideBranches";
import SideBranchThreadBody from "./SideBranchThreadBody";

interface SideBranchPortalStackProps {
  stack: readonly SideBranch[];
  allBranches: readonly SideBranch[];
  streamingByBranchId: Readonly<Record<string, SideBranchStreamState>>;
  streamingBranchIds?: ReadonlySet<string>;
  geminiStatus: GeminiConfigStatus | null;
  quickAskOpen?: boolean;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
  onShrinkToPopup: () => void;
  onPopToDepth: (depthIndex: number) => void;
  onSend: (branchId: string, prompt: string) => void;
  onRetry: (branchId: string, messageId: string) => void;
  onCancel: (branchId: string) => void;
  onForkFromMessage: (
    parentBranchId: string,
    messageKey: string,
    messageIndex: number,
    triggerEl: HTMLElement,
  ) => void;
  onOpenChildBranch: (branchId: string) => void;
  onOpenSettings: () => void;
}

export default function SideBranchPortalStack({
  stack,
  allBranches,
  streamingByBranchId,
  streamingBranchIds,
  geminiStatus,
  quickAskOpen = false,
  onGeminiStatusChange,
  onShrinkToPopup,
  onPopToDepth,
  onSend,
  onRetry,
  onCancel,
  onForkFromMessage,
  onOpenChildBranch,
  onOpenSettings,
}: SideBranchPortalStackProps) {
  useEffect(() => {
    if (quickAskOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onPopToDepth(stack.length - 2);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onPopToDepth, quickAskOpen, stack.length]);

  if (stack.length === 0) return null;

  return (
    <div
      className="sb-portal-backdrop"
      data-native-web-keyboard
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="sb-portal-peeking-strip is-main"
        title="Return to main transcript (Esc)"
        aria-label="Return to main transcript"
        onClick={() => onPopToDepth(-1)}
      >
        <span className="sb-portal-peeking-label">Main</span>
      </button>

      {stack.map((branch, depth) => {
        const isTop = depth === stack.length - 1;
        const leftPx = Math.min(30 + depth * 24, 150);
        const childrenByMsg = new Map<string, SideBranch[]>();
        for (const candidate of allBranches) {
          if (candidate.parentBranchId !== branch.id) continue;
          const bucket = childrenByMsg.get(candidate.anchorTurnKey) ?? [];
          bucket.push(candidate);
          childrenByMsg.set(candidate.anchorTurnKey, bucket);
        }

        return (
          <section
            key={branch.id}
            className={`sb-portal-sheet${isTop ? " is-top" : " is-covered"}`}
            style={{ left: leftPx, zIndex: 35 + depth }}
            role={isTop ? "dialog" : undefined}
            aria-label={`Side branch portal: ${branch.title}`}
          >
            {!isTop ? (
              <button
                type="button"
                className="sb-portal-peeking-strip is-layer"
                title={`Return to ${branch.title}`}
                aria-label={`Return to ${branch.title}`}
                onClick={() => onPopToDepth(depth)}
              >
                <span className="sb-portal-peeking-label">{branch.title}</span>
              </button>
            ) : (
              <>
                <header className="sb-sheet-header">
                  <div className="sb-sheet-title-wrap">
                    <GitBranch size={13} aria-hidden="true" />
                    <span className="sb-sheet-title">{branch.title}</span>
                  </div>
                  <div className="sb-sheet-actions">
                    <button
                      type="button"
                      className="sb-icon-btn"
                      title="Shrink to floating popup"
                      aria-label="Shrink to floating popup"
                      onClick={onShrinkToPopup}
                    >
                      <Minimize2 size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="sb-icon-btn"
                      title="Close to main transcript"
                      aria-label="Close to main transcript"
                      onClick={() => onPopToDepth(-1)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </header>

                <SideBranchThreadBody
                  branch={branch}
                  childBranchesByMessageKey={childrenByMsg}
                  streamingBranchIds={streamingBranchIds}
                  streamState={streamingByBranchId[branch.id] ?? null}
                  geminiStatus={geminiStatus}
                  onGeminiStatusChange={onGeminiStatusChange}
                  onSend={(prompt) => onSend(branch.id, prompt)}
                  onRetry={(messageId) => onRetry(branch.id, messageId)}
                  onCancel={() => onCancel(branch.id)}
                  onForkFromMessage={(msgKey, msgIdx, el) =>
                    onForkFromMessage(branch.id, msgKey, msgIdx, el)
                  }
                  onOpenChildBranch={onOpenChildBranch}
                  onOpenSettings={onOpenSettings}
                  autoFocusComposer
                />
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
