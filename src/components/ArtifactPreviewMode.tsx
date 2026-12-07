import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Popover, PopoverPortal, SegmentedControl, Switch, useAnchoredPopover } from "./ui";
import { normalizeArtifactPreviewSettings, type ArtifactPreviewInfo, type ArtifactPreviewSettings } from "../lib/artifactPreview";

export default function ArtifactPreviewMode({ info, open, onOpenChange, onApply, busy, error, suggestStaticSite = false, onEscapeHandlerChange }: {
  info: ArtifactPreviewInfo;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (settings: ArtifactPreviewSettings, remember: boolean) => void;
  busy: boolean;
  error: string | null;
  suggestStaticSite?: boolean;
  onEscapeHandlerChange?: (handler: (() => boolean) | null) => void;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState(info.settings);
  const [remember, setRemember] = useState(true);
  const close = useCallback(() => { onOpenChange(false); }, [onOpenChange]);
  const position = useAnchoredPopover({ open, onClose: close, triggerRef, popoverRef,
    preferredWidth: 360, align: "end", prefer: "below", closeOnTab: false });
  const wasOpen = useRef(false);
  const focusPending = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      setDraft({ ...info.settings, staticSite: suggestStaticSite || info.settings.staticSite });
      // Folder settings are remembered unless the user opts out for this Apply.
      setRemember(true);
      focusPending.current = true;
    }
    wasOpen.current = open;
  }, [open, info, suggestStaticSite]);
  useLayoutEffect(() => {
    if (open && position && focusPending.current) {
      popoverRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
      focusPending.current = false;
    }
  }, [open, position]);
  const dismiss = useCallback(() => { close(); triggerRef.current?.focus(); }, [close]);
  useLayoutEffect(() => {
    if (!open || !onEscapeHandlerChange) return;
    onEscapeHandlerChange(() => { dismiss(); return true; });
    return () => onEscapeHandlerChange(null);
  }, [open, onEscapeHandlerChange, dismiss]);
  return <>
    <Button ref={triggerRef} size="sm" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => onOpenChange(!open)}>
      {info.settings.staticSite ? "View as site" : "View as file"}<ChevronDown size={14} aria-hidden="true" />
    </Button>
    {open && <PopoverPortal><Popover ref={popoverRef} id={id} role="dialog" aria-label="Preview mode"
      className="artifact-preview-mode" style={position ?? { visibility: "hidden" }}
      onKeyDown={(event) => {
        // Keep ordinary Tab order within this small form; dismiss at either edge.
        if (event.key !== "Tab") return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')]
          .filter((item) => !(item instanceof HTMLInputElement) || item.type !== "radio" || item.checked);
        const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
        if (document.activeElement === edge) { dismiss(); }
      }}>
      <strong>Preview mode</strong>
      <SegmentedControl name={`${id}-mode`} aria-label="Preview mode" value={draft.staticSite ? "site" : "file"}
        disabled={busy} options={[{ value: "file", label: "View as file" }, { value: "site", label: "View as site" }]}
        onChange={(value) => setDraft({ ...draft, staticSite: value === "site" })} />
      <p className="artifact-preview-mode-summary">{draft.staticSite
        ? <>Loads pages, CSS, JavaScript, JSON, images, fonts and WebAssembly from <span className="artifact-preview-mode-folder">{info.folder}</span>.</>
        : "Only this HTML file can be read."}</p>
      {draft.staticSite && <p>Network requests are allowed, including HTTPS services on private hosts and secure WebSockets.</p>}
      {draft.staticSite && <p>Access to files outside this folder is blocked.</p>}
      {!draft.staticSite && <label className="artifact-preview-mode-option" htmlFor={`${id}-network`}>Allow network requests
        <Switch id={`${id}-network`} checked={draft.allowNetwork} disabled={busy}
          onChange={(allowNetwork) => setDraft({ ...draft, allowNetwork })} /></label>}
      {!draft.staticSite && draft.allowNetwork && <p>Allows HTTPS services, including private hosts, and secure WebSockets.</p>}
      <label className="artifact-preview-mode-option" htmlFor={`${id}-remember`}>Remember for this folder
        <Switch id={`${id}-remember`} checked={remember} disabled={busy} onChange={setRemember} /></label>
      {error && <p role="alert">{error}</p>}
      <div className="artifact-preview-mode-actions">
        <Button size="sm" disabled={busy} onClick={dismiss}>Cancel</Button>
        <Button size="sm" tone="primary" disabled={busy} onClick={() => onApply(normalizeArtifactPreviewSettings(draft), remember)}>{busy ? "Applying…" : "Apply & reload"}</Button>
      </div>
    </Popover></PopoverPortal>}
  </>;
}
