import type { ReactNode } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { ResearchTitlebarPortal } from "./ResearchTitlebarSlots";

interface ResearchHistoryNavProps {
  canGoBack?: boolean;
  canGoForward?: boolean;
  backTitle?: string;
  forwardTitle?: string;
  onBack?: () => void;
  onForward?: () => void;
}

/** Browser-style back/forward pair at the left edge of a research document
 * header. Renders disabled when no handlers/ability are supplied, which is
 * the whole state for placeholder and composer headers. */
export function ResearchHistoryNav({
  canGoBack = false,
  canGoForward = false,
  backTitle,
  forwardTitle,
  onBack,
  onForward,
}: ResearchHistoryNavProps) {
  return (
    <div className="research-history-nav" aria-label="Research history">
      <button
        type="button"
        className="control-button research-history-button"
        disabled={!canGoBack}
        title={backTitle}
        aria-label="Back"
        onClick={onBack}
      >
        <ArrowLeft size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="control-button research-history-button"
        disabled={!canGoForward}
        title={forwardTitle}
        aria-label="Forward"
        onClick={onForward}
      >
        <ArrowRight size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

interface ResearchDocumentFrameProps {
  /** Single inert breadcrumb entry naming the page. */
  title: string;
  hidden?: boolean;
  headerActions?: ReactNode;
  children: ReactNode;
  canGoBack?: boolean;
  canGoForward?: boolean;
  backTitle?: string;
  forwardTitle?: string;
  onBack?: () => void;
  onForward?: () => void;
  onBackToFeed?: () => void;
}

/** Page chrome for research states other than a live document (loading,
 * Recent Activity, the new-document composer). The frame portals inert
 * history controls and a one-entry breadcrumb into the titlebar and wraps the
 * state's body. ResearchDocument portals its own interactive breadcrumb and
 * run controls but reuses ResearchHistoryNav. */
export function ResearchDocumentFrame({
  title,
  hidden = false,
  headerActions,
  children,
  canGoBack,
  canGoForward,
  backTitle,
  forwardTitle,
  onBack,
  onForward,
  onBackToFeed,
}: ResearchDocumentFrameProps) {
  return (
    <div className="research-workspace" hidden={hidden}>
      <ResearchTitlebarPortal side="left" hidden={hidden}>
        <ResearchHistoryNav
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          backTitle={backTitle}
          forwardTitle={forwardTitle}
          onBack={onBack}
          onForward={onForward}
        />
        <div className="research-breadcrumb" aria-label="Research path">
          {onBackToFeed ? (
            <span className="research-breadcrumb-root">
              <button
                className="control-button"
                type="button"
                onClick={onBackToFeed}
              >
                Research
              </button>
              <span className="research-breadcrumb-separator" aria-hidden="true">
                /
              </span>
            </span>
          ) : null}
          <span>
            <button className="control-button" type="button" disabled>
              {title}
            </button>
          </span>
        </div>
      </ResearchTitlebarPortal>
      {headerActions ? (
        <ResearchTitlebarPortal side="right" hidden={hidden}>
          {headerActions}
        </ResearchTitlebarPortal>
      ) : null}
      <main className="research-document">{children}</main>
    </div>
  );
}
