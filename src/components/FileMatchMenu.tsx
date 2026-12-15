import { useLayoutEffect, useRef, useState } from "react";
import { browserOpenLocalPath, type FileChoices } from "../lib/api";
import { Menu, MenuDivider, MenuItem, MenuSectionLabel, PopoverPortal, useAnchoredPopover } from "./ui";

export interface FileMatchState {
  paneId: string;
  name: string;
  messageCwd?: string;
  choices: FileChoices;
  trigger: HTMLElement;
}

export function messageDirectory(trigger?: HTMLElement | null) {
  return trigger?.closest<HTMLElement>("[data-message-cwd]")?.dataset.messageCwd;
}

interface FileMatchMenuProps {
  match: FileMatchState;
  onSelect: (path: string) => void;
  onClose: () => void;
}

export default function FileMatchMenu({ match, onSelect, onClose }: FileMatchMenuProps) {
  const { paneId, name, messageCwd, trigger } = match;
  const [expanded, setExpanded] = useState<FileChoices | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const choices = expanded ?? match.choices;
  const triggerRef = useRef<HTMLElement | null>(trigger);
  const menuRef = useRef<HTMLDivElement | null>(null);
  triggerRef.current = trigger;
  const style = useAnchoredPopover({
    open: true,
    onClose,
    triggerRef,
    popoverRef: menuRef,
    preferredWidth: 360,
  });

  const positioned = style !== null;
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !positioned) return;
    const first = menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
    (first ?? menu).focus();
  }, [choices, failed, positioned]);

  async function expand() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await browserOpenLocalPath(paneId, name, undefined, messageCwd, true);
      if (result.disposition === "choices") setExpanded(result.choices);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopoverPortal>
      <Menu
        ref={menuRef}
        className="file-match-menu"
        style={style ?? { visibility: "hidden" }}
        aria-label={`Choose ${name}`}
        aria-busy={busy}
        tabIndex={-1}
        autoFocusFirst={false}
      >
        {choices.groups.map(({ root, branch, current, paths }) => {
          const label = branch ?? (root.split("/").pop() || root);
          return (
            <div key={root} role="group" aria-label={current ? `${label}, current` : label}>
              <MenuSectionLabel title={root}>{label}{current && " · Current"}</MenuSectionLabel>
              {paths.map((path) => (
                <MenuItem key={path} title={path} onClick={() => onSelect(path)}>
                  {path.slice(root === "/" ? 1 : root.length + 1)}
                </MenuItem>
              ))}
            </div>
          );
        })}
        {!choices.groups.length && !busy && !failed && <MenuItem disabled>File not found</MenuItem>}
        {failed && <MenuItem disabled>Couldn’t search worktrees</MenuItem>}
        {choices.canExpand && (
          <>
            <MenuDivider />
            <MenuItem aria-disabled={busy} onClick={() => void expand()}>
              {busy ? "Searching…" : "Search all worktrees"}
            </MenuItem>
          </>
        )}
      </Menu>
    </PopoverPortal>
  );
}
