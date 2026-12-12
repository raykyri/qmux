import { Maximize2, PanelRightClose, PanelRightOpen } from "lucide-react";
import { Button } from "../../components/ui";

export const EXPAND_TOGGLE_SHORTCUT_LABEL = "⌘⇧E / Ctrl+Shift+E";
export const RIGHT_BAR_TOGGLE_SHORTCUT_LABEL = "⇧⌘L";

export function ExpandTranscriptsButton({
  className,
  onClick,
}: {
  className: string;
  onClick?: () => void;
}) {
  return (
    <Button
      variant="icon"
      className={className}
      title={`Expand transcripts (${EXPAND_TOGGLE_SHORTCUT_LABEL})`}
      aria-label="Expand transcripts"
      onClick={onClick}
    >
      <Maximize2 size={14} aria-hidden="true" />
    </Button>
  );
}

export function TerminalToolbar({
  paneId,
  collapsed,
  showExpand,
  expand,
  toggle,
}: {
  paneId: string;
  collapsed?: boolean;
  showExpand?: boolean;
  expand?: () => void;
  toggle?: (paneId: string, collapsed: boolean) => void;
}) {
  const label = collapsed ? "Show right sidebar" : "Collapse right sidebar";
  return (
    <>
      {showExpand && (
        <ExpandTranscriptsButton className="turn-pane-header-button" onClick={expand} />
      )}
      {collapsed !== undefined && (
        <Button
          variant="icon"
          className="turn-pane-header-button"
          title={`${label} (${RIGHT_BAR_TOGGLE_SHORTCUT_LABEL})`}
          aria-label={label}
          onClick={() => toggle?.(paneId, collapsed)}
        >
          {collapsed ? (
            <PanelRightOpen size={14} aria-hidden="true" />
          ) : (
            <PanelRightClose size={14} aria-hidden="true" />
          )}
        </Button>
      )}
    </>
  );
}
