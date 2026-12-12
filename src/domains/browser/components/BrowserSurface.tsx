import {
  ArrowLeft,
  ArrowRight,
  Expand,
  ExternalLink,
  Minimize2,
  RotateCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Button, Input } from "../../../components/ui";
import ArtifactPreviewMode from "../../../components/ArtifactPreviewMode";
import { blockedPreviewSummary, configureArtifactPreview, getArtifactPreviewInfo, type ArtifactPreviewInfo, type ArtifactPreviewSettings } from "../../../lib/artifactPreview";
import type { BrowserOverlaySize } from "../../../appTypes";
import { navigateHumanBrowserHistory, type HumanBrowserSnapshot } from "../../../lib/api";
import { useBrowserPopoutResize } from "../hooks/useBrowserPopoutResize";
import { useHumanBrowserSurface, type HumanBrowserSurfaceOptions } from "../hooks/useHumanBrowserSurface";
import { nativeResizeHandleProps } from "../../../lib/nativeTerminalKeyboard";

function ignoreBrowserCommand(command: Promise<unknown>) {
  void command.catch(() => undefined);
}

interface BrowserSurfaceProps extends HumanBrowserSurfaceOptions {
  sourceLabel?: string;
  previewStatus?: ReactNode;
  size?: BrowserOverlaySize | null;
  fullWidth: boolean;
  toggleShortcutLabel?: string | null;
  onEscapeHandlerChange?: (handler: (() => boolean) | null) => void;
  onRefresh: () => void;
  // Open the current page, or a protected preview's source file, externally.
  onOpenExternal: (currentUrl?: string) => void;
  // Close the overlay.
  onClose: () => void;
  // Persist a user-resized overlay size in the app's per-pane React state.
  onResize: (size: BrowserOverlaySize) => void;
  // Expand across the transcript pane, or restore the browser's saved width.
  onFullWidthChange: (fullWidth: boolean) => void;
}

export default function BrowserSurface(props: BrowserSurfaceProps) {
  const {
    sourceLabel, previewStatus, url, sandbox, fullWidth, onEscapeHandlerChange,
    onNavigate, onClose, occluded,
  } = props;
  const { overlayRef, resizeRegionRef, overlayStyle, resizing, startResize } =
    useBrowserPopoutResize(props);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const [previewInfo, setPreviewInfo] = useState<ArtifactPreviewInfo | null>(null);
  const [previewModeOpen, setPreviewModeOpen] = useState(false);
  const bannerTrigger = useRef<HTMLButtonElement>(null);
  const [suggestStaticSite, setSuggestStaticSite] = useState(false);
  const previewOrigin = (() => {
    if (!url) return null;
    try { return new URL(url).origin; } catch { return url; }
  })();
  const previewGeneration = useRef(0);
  useLayoutEffect(() => {
    previewGeneration.current += 1;
    return () => { previewGeneration.current += 1; };
  }, [previewOrigin]);
  const [previewModeBusy, setPreviewModeBusy] = useState(false);
  const [previewModeError, setPreviewModeError] = useState<string | null>(null);
  const previewUrlRef = useRef(url);
  previewUrlRef.current = url;
  const refreshPreviewInfoRef = useRef<() => void>(() => {});
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0;
    setPreviewInfo(null);
    setSuggestStaticSite(false);
    setPreviewModeOpen(false);
    setPreviewModeBusy(false);
    setPreviewModeError(null);
    if (!sandbox || !previewOrigin || sourceLabel) return;
    const refresh = async () => {
      const current = ++sequence;
      clearTimeout(timer);
      const target = previewUrlRef.current;
      if (!target) return;
      try {
        const info = await getArtifactPreviewInfo(target);
        if (cancelled || current !== sequence) return;
        setPreviewInfo(info);
        if (info) timer = setTimeout(() => void refresh(), 1500);
      } catch { /* Non-configurable previews keep their existing controls. */ }
    };
    refreshPreviewInfoRef.current = () => void refresh();
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      refreshPreviewInfoRef.current = () => {};
    };
  }, [previewOrigin, sandbox, sourceLabel]);
  useEffect(() => { refreshPreviewInfoRef.current(); }, [url]);

  const applyPreviewMode = async (settings: ArtifactPreviewSettings, remember: boolean) => {
    if (!url || previewModeBusy) return;
    const source = url;
    const generation = previewGeneration.current;
    const isCurrent = () => previewGeneration.current === generation;
    setPreviewModeBusy(true);
    setPreviewModeError(null);
    try {
      const next = await configureArtifactPreview(source, settings, remember);
      if (!isCurrent()) return;
      setPreviewModeOpen(false);
      addressInputRef.current?.focus();
      onNavigate(next);
    } catch (error) {
      if (isCurrent()) setPreviewModeError(error instanceof Error ? error.message : String(error));
    } finally {
      if (isCurrent()) setPreviewModeBusy(false);
    }
  };

  const { bodyRef, humanBrowserError, humanBrowserSnapshot } = useHumanBrowserSurface({
    ...props,
    occluded: occluded || previewModeOpen,
  });

  useLayoutEffect(() => {
    if (sourceLabel) {
      overlayRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    } else {
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
    }
  }, [sourceLabel]);

  return (
    <div
      ref={overlayRef}
      className={`browser-overlay${url ? "" : " is-empty"}${fullWidth ? " is-full-width" : ""}${resizing ? " is-resizing" : ""}`}
      style={overlayStyle}
      role="region"
      aria-label={sourceLabel ? "Remote file preview" : "Browser overlay"}
      onKeyDown={(event) => {
        if (sourceLabel && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <BrowserToolbar
        {...props}
        addressInputRef={addressInputRef}
        humanBrowserSnapshot={humanBrowserSnapshot}
        previewInfo={previewInfo}
        previewControl={previewInfo && (
          <ArtifactPreviewMode
            key={previewOrigin ?? undefined}
            info={previewInfo}
            open={previewModeOpen}
            suggestStaticSite={suggestStaticSite}
            bannerTrigger={bannerTrigger}
            onEscapeHandlerChange={onEscapeHandlerChange}
            onOpenChange={(open) => { setSuggestStaticSite(false); setPreviewModeOpen(open); }}
            onApply={(settings, remember) => void applyPreviewMode(settings, remember)}
            busy={previewModeBusy}
            error={previewModeError}
          />
        )}
      />
      {previewStatus}
      {previewInfo && (previewInfo.blockedAssets > 0 || previewInfo.networkBlocked) &&
        <div className="browser-preview-blocked" role="status">
          <TriangleAlert size={17} aria-hidden="true" />
          <BlockedPreviewMessage info={previewInfo} />
          <Button ref={bannerTrigger} size="sm" aria-haspopup="dialog" aria-expanded={suggestStaticSite && previewModeOpen}
            onClick={() => {
              const next = !(suggestStaticSite && previewModeOpen);
              setSuggestStaticSite(next);
              setPreviewModeOpen(next);
            }}>View as site...</Button>
        </div>}
      <BrowserContent
        bodyRef={bodyRef}
        humanBrowser={url !== null}
        humanBrowserError={humanBrowserError}
        sourceLabel={sourceLabel}
      />
      {fullWidth ? null : (
        <div
          ref={resizeRegionRef}
          className="browser-overlay-resize-border"
          {...nativeResizeHandleProps()}
          role="separator"
          aria-label="Resize browser height"
          title="Drag to resize browser height"
          onPointerDown={(event) => startResize(event, false)}
        >
          <div
            className="browser-overlay-resize-corner"
            role="separator"
            aria-label="Resize browser"
            title="Drag to resize browser"
            onPointerDown={(event) => startResize(event, true)}
          />
        </div>
      )}
    </div>
  );
}

function BlockedPreviewMessage({ info }: { info: ArtifactPreviewInfo }) {
  const paths = info.blockedPaths?.slice(0, 3);
  if (!paths?.length) return <span>{blockedPreviewSummary(info)}</span>;
  const project = info.suggestedRoot?.split("/").pop();
  return <div>
    <strong>{info.networkBlocked ? blockedPreviewSummary(info) :
      info.blockedStylesAndScripts ? "Some styles and scripts were blocked" : "Some local files were blocked"}</strong>
    <div>This page needs {paths.every(path => path.endsWith("/")) ? "files from " : ""}
      {paths.map((path, index) => <Fragment key={path}>
        {index > 0 && (index < paths.length - 1 ? ", " : paths.length === 2 ? " and " : ", and ")}
        <span className="browser-preview-path">{path}</span>
      </Fragment>)}
      {project && <> in the <span className="browser-preview-path">{project}</span> project</>}.
    </div>
  </div>;
}

function BrowserToolbar({
  paneId, sourceLabel, url, sandbox, fullWidth, toggleShortcutLabel,
  onNavigate, onRefresh, onOpenExternal, onClose, onFullWidthChange,
  humanBrowserSnapshot, previewInfo, previewControl, addressInputRef,
}: Pick<BrowserSurfaceProps,
  "paneId" | "sourceLabel" | "url" | "sandbox" | "fullWidth" | "toggleShortcutLabel" |
  "onNavigate" | "onRefresh" | "onOpenExternal" | "onClose" | "onFullWidthChange"
> & {
  humanBrowserSnapshot: HumanBrowserSnapshot | null;
  previewInfo: ArtifactPreviewInfo | null;
  previewControl: ReactNode;
  addressInputRef: RefObject<HTMLInputElement | null>;
}) {
  const humanBrowser = url !== null;
  // Editable copy of the address, re-synced whenever the loaded URL changes so the
  // bar tracks navigation without clobbering what the user is mid-typing.
  const [draft, setDraft] = useState(url ?? "");
  const addressEditedRef = useRef(false);
  useEffect(() => {
    // Opening auto-focuses the address; only an actual edit should prevent
    // navigation events from updating it.
    if (!addressEditedRef.current) {
      setDraft(url ?? "");
    }
  }, [url]);

  const closeTitle = toggleShortcutLabel
    ? `Hide browser (Esc, ${toggleShortcutLabel})`
    : "Hide browser (Esc)";
  function navigateHistory(direction: "back" | "forward") {
    if (humanBrowser) {
      ignoreBrowserCommand(navigateHumanBrowserHistory(paneId, direction));
    }
  }

  return (
    <div className="browser-overlay-nav">
      <button
        type="button"
        className="icon-button browser-overlay-button browser-overlay-close-button"
        title={closeTitle}
        aria-label="Hide browser"
        onClick={onClose}
      >
        <X size={14} aria-hidden="true" />
      </button>
      <div className="browser-overlay-history-controls" role="group" aria-label="Page history">
        <button
          type="button"
          className="icon-button browser-overlay-button"
          title="Go back"
          aria-label="Go back"
          onClick={() => navigateHistory("back")}
          disabled={!humanBrowser || !humanBrowserSnapshot?.canGoBack}
        >
          <ArrowLeft size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button browser-overlay-button"
          title="Go forward"
          aria-label="Go forward"
          onClick={() => navigateHistory("forward")}
          disabled={!humanBrowser || !humanBrowserSnapshot?.canGoForward}
        >
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>
      <form
        className="browser-overlay-nav-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!sourceLabel && (!previewInfo || addressEditedRef.current)) onNavigate(draft);
          event.currentTarget.querySelector("input")?.blur();
        }}
      >
        <Input
          ref={addressInputRef}
          type="text"
          className="browser-overlay-url"
          value={sourceLabel ?? (previewInfo && !addressEditedRef.current ? previewInfo.source : draft)}
          readOnly={sourceLabel !== undefined}
          aria-label={sourceLabel ? "Remote file path" : "Address"}
          onChange={(event) => {
            addressEditedRef.current = true;
            setDraft(event.currentTarget.value);
          }}
          onBlur={() => {
            addressEditedRef.current = false;
            setDraft(url ?? "");
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setDraft(url ?? "");
              event.currentTarget.blur();
            }
          }}
          placeholder="Enter a URL"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
        />
      </form>
      <div className="browser-overlay-nav-controls">
        {previewControl}
        <button
          type="button"
          className={`icon-button browser-overlay-button${fullWidth ? " is-active" : ""}`}
          title={fullWidth ? "Restore browser width" : "Expand browser to full width"}
          aria-label={fullWidth ? "Restore browser width" : "Expand browser to full width"}
          aria-pressed={fullWidth}
          onClick={() => onFullWidthChange(!fullWidth)}
        >
          {fullWidth ? (
            <Minimize2 size={14} aria-hidden="true" />
          ) : (
            <Expand size={14} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="icon-button browser-overlay-button"
          title={sourceLabel ? "Refresh from remote" : "Refresh browser"}
          aria-label={sourceLabel ? "Refresh from remote" : "Refresh browser"}
          onClick={onRefresh}
        >
          <RotateCw size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button browser-overlay-button"
          title={sandbox ? "Open source file externally" : "Open in external browser"}
          aria-label={sandbox ? "Open source file externally" : "Open in external browser"}
          onClick={() => onOpenExternal(url ?? undefined)}
          disabled={!url || sourceLabel !== undefined}
        >
          <ExternalLink size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function BrowserContent({
  bodyRef, humanBrowser, humanBrowserError, sourceLabel,
}: {
  bodyRef: RefObject<HTMLDivElement | null>;
  humanBrowser: boolean;
  humanBrowserError: string | null;
  sourceLabel?: string;
}) {
  return (
    <div ref={bodyRef} className="browser-overlay-body">
      {humanBrowser ? (
        <div className="browser-overlay-native-slot" aria-label="WebKit browser content">
          {humanBrowserError ? <p>{humanBrowserError}</p> : null}
        </div>
      ) : sourceLabel ? null : (
        <div className="browser-overlay-empty">
          <p>
            Nothing loaded yet. Run <code>qmux open &lt;file&gt;</code> (or enter a
            <code>http://localhost</code> URL above) to render a page here.
          </p>
        </div>
      )}
    </div>
  );
}
