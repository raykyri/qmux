import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Dialog, DialogActions, DialogRoot, DialogTitle, NativeSelect, Popover, PopoverPortal, SegmentedControl, Switch, useAnchoredPopover } from "./ui";
import { normalizeArtifactPreviewSettings, type ArtifactPreviewInfo, type ArtifactPreviewSettings } from "../lib/artifactPreview";

interface PreviewModeProps {
  info: ArtifactPreviewInfo;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (settings: ArtifactPreviewSettings, remember: boolean) => void;
  busy: boolean;
  error: string | null;
  suggestStaticSite?: boolean;
  onEscapeHandlerChange?: (handler: (() => boolean) | null) => void;
}

export default function ArtifactPreviewMode(props: PreviewModeProps) {
  const { info, open, onOpenChange, busy, suggestStaticSite, onEscapeHandlerChange } = props;
  const toolbarOpen = open && !suggestStaticSite;
  const id = useId();
  const toolbarTrigger = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const position = useAnchoredPopover({ open: toolbarOpen, onClose: close, triggerRef: toolbarTrigger, popoverRef,
    preferredWidth: 360, align: "end", prefer: "below", closeOnTab: false });
  const positioned = toolbarOpen && !!position;
  useLayoutEffect(() => {
    if (positioned) popoverRef.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  }, [positioned]);
  const dismiss = useCallback(() => {
    if (suggestStaticSite && busy) return;
    close();
    if (!suggestStaticSite) toolbarTrigger.current?.focus();
  }, [busy, close, suggestStaticSite]);
  useLayoutEffect(() => {
    if (!open || !onEscapeHandlerChange) return;
    onEscapeHandlerChange(() => { dismiss(); return true; });
    return () => onEscapeHandlerChange(null);
  }, [open, onEscapeHandlerChange, dismiss]);
  const fields = <PreviewSettings {...props} dismiss={dismiss} />;
  return <>
    <Button ref={toolbarTrigger} size="sm" aria-haspopup="dialog" aria-expanded={toolbarOpen}
      aria-controls={toolbarOpen ? id : undefined} onClick={() => onOpenChange(!open)}>
      {info.settings.staticSite ? "View as site" : "View as file"}<ChevronDown size={14} aria-hidden="true" />
    </Button>
    {open && suggestStaticSite && (
      <DialogRoot onDismiss={close} dismissDisabled={busy}>
        <Dialog className="artifact-preview-mode" aria-labelledby={id}>
          <DialogTitle id={id}>View as site</DialogTitle>
          {fields}
        </Dialog>
      </DialogRoot>
    )}
    {toolbarOpen && <PopoverPortal><Popover ref={popoverRef} id={id} role="dialog" aria-label="Preview mode"
      className="artifact-preview-mode" style={position ?? { visibility: "hidden" }}
      onKeyDown={(event) => {
        // Keep ordinary Tab order within this small form; dismiss at either edge.
        if (event.key !== "Tab") return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
          .filter((item) => !(item instanceof HTMLInputElement) || item.type !== "radio" || item.checked);
        const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
        if (document.activeElement === edge) { dismiss(); }
      }}>
      <strong>Preview mode</strong>
      {fields}
    </Popover></PopoverPortal>}
  </>;
}

function compactFolder(path: string) {
  const parts = path.split("/");
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : path;
}

// Mount a fresh draft per opening and keep it stable across preview polling.
function PreviewSettings({ info, suggestStaticSite, onApply, busy, error, dismiss }:
  PreviewModeProps & { dismiss: () => void }) {
  const id = useId();
  const [draft, setDraft] = useState<ArtifactPreviewSettings>(() => suggestStaticSite
    ? { ...info.settings, staticSite: true, siteRoot: info.suggestedRoot ?? info.settings.siteRoot }
    : info.settings);
  const [remember, setRemember] = useState(!info.sessionOnly);
  const roots = [...new Set([info.suggestedRoot, info.settings.siteRoot, draft.siteRoot].filter((path): path is string => !!path))];
  const folder = draft.siteRoot ?? info.folder;
  const pageFolder = info.folder.split("/").pop() || info.folder;
  const choices = ["", ...roots].map(value => {
    const path = value || info.folder;
    return { value, path, label: compactFolder(path) };
  });
  const uniqueLabels = new Set(choices.map(choice => choice.label)).size === choices.length;
  return <>
    {!suggestStaticSite && <SegmentedControl name={`${id}-mode`} aria-label="Preview mode" value={draft.staticSite ? "site" : "file"}
      disabled={busy} options={[{ value: "file", label: "View as file" }, { value: "site", label: "View as site" }]}
      onChange={(value) => setDraft({ ...draft, staticSite: value === "site" })} />}
    {draft.staticSite ? (
      roots.length > 0 ? <label className="artifact-preview-mode-root">Load local assets only from
        <NativeSelect value={draft.siteRoot ?? ""} disabled={busy} title={folder} aria-description={folder}
          onChange={event => setDraft({ ...draft, siteRoot: event.target.value || undefined })}>
          {choices.map(({ value, path, label }) => (
            <option key={value} value={value} title={path}>{uniqueLabels ? label : path}</option>
          ))}
        </NativeSelect>
      </label> : <p>Load local assets only from <span className="artifact-preview-mode-folder"
        title={folder} aria-description={folder}>{compactFolder(folder)}</span></p>
    ) : <p>Only this HTML file can be read.</p>}
    {!draft.staticSite && <label className="artifact-preview-mode-option" htmlFor={`${id}-network`}>Allow network requests
      <Switch id={`${id}-network`} checked={draft.allowNetwork} disabled={busy}
        onChange={(allowNetwork) => setDraft({ ...draft, allowNetwork })} /></label>}
    {!draft.staticSite && draft.allowNetwork && <p>Allows HTTPS services, including private hosts, and secure WebSockets.</p>}
    {!info.sessionOnly && <label className="artifact-preview-mode-option" htmlFor={`${id}-remember`}>
      {draft.staticSite ? <span title={info.folder}>Always use for pages in “{pageFolder}”</span> : "Remember for this folder"}
      <Switch id={`${id}-remember`} aria-description={draft.staticSite ? info.folder : undefined} checked={remember} disabled={busy} onChange={setRemember} /></label>}
    {error && <p role="alert">{error}</p>}
    <DialogActions>
      <Button size="sm" disabled={busy} onClick={dismiss}>Cancel</Button>
      <Button size="sm" tone="primary" disabled={busy} onClick={() => onApply(normalizeArtifactPreviewSettings(draft), remember)}>{busy ? "Applying…" : draft.staticSite ? "Reload" : "Apply & reload"}</Button>
    </DialogActions>
  </>;
}
