import { createContext, forwardRef, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type {
  FormHTMLAttributes,
  HTMLAttributes,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  Ref,
} from "react";
import { createPortal } from "react-dom";
import { claimNativeTerminalPointerForWebOverlay } from "../../lib/api";
import { classNames } from "./classNames";

interface DialogContextValue {
  onDismiss?: () => void;
  dismissDisabled: boolean;
}

const DialogContext = createContext<DialogContextValue | null>(null);
let inertModalCount = 0;
let appRootWasInert = false;
// Body-portaled global controls must honor the same ordinary modal boundary
// as #root. Native-content dialogs leave those global controls available.
let blockingDialogCount = 0;
const blockingDialogListeners = new Set<() => void>();
const subscribeBlockingDialog = (listener: () => void) => {
  blockingDialogListeners.add(listener);
  return () => { blockingDialogListeners.delete(listener); };
};
const blockingDialogOpen = () => blockingDialogCount > 0;
function changeBlockingDialogCount(delta: number) {
  const wasOpen = blockingDialogOpen();
  blockingDialogCount = Math.max(0, blockingDialogCount + delta);
  if (wasOpen !== blockingDialogOpen()) blockingDialogListeners.forEach((listener) => listener());
}
export function useBlockingDialogOpen(): boolean {
  return useSyncExternalStore(subscribeBlockingDialog, blockingDialogOpen, () => false);
}
const focusableSelector = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function assignRef<ElementType>(ref: Ref<ElementType> | undefined, value: ElementType | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

function focusableElements(backdrop: HTMLElement): HTMLElement[] {
  return Array.from(backdrop.querySelectorAll<HTMLElement>(focusableSelector)).filter(
    (element) =>
      element.tabIndex >= 0 && !element.hidden && element.getAttribute("aria-hidden") !== "true",
  );
}

function useModalLifecycle(
  backdropRef: React.RefObject<HTMLDivElement | null>,
  onDismiss: (() => void) | undefined,
  dismissDisabled: boolean,
  inertAppRoot: boolean,
  nativeContent: boolean,
) {
  const restoreFocusRef = useRef<Element | null>(
    typeof document === "undefined" ? null : document.activeElement,
  );
  const onDismissRef = useRef(onDismiss);
  const dismissDisabledRef = useRef(dismissDisabled);
  onDismissRef.current = onDismiss;
  dismissDisabledRef.current = dismissDisabled;

  useLayoutEffect(() => {
    const backdrop = backdropRef.current;
    if (!backdrop) return;
    const dialog = backdrop.querySelector<HTMLElement>("[role='dialog']");
    if (dialog && !dialog.contains(document.activeElement)) {
      // Native content will take first responder once its geometry is ready.
      // Focusing a web control here would instead claim keyboard ownership.
      const initial =
        dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]") ??
        (nativeContent ? dialog : focusableElements(dialog)[0] ?? dialog);
      if (initial === dialog && !dialog.hasAttribute("tabindex")) dialog.tabIndex = -1;
      initial.focus();
    }

    const appRoot = inertAppRoot ? document.getElementById("root") : null;
    if (appRoot) {
      if (inertModalCount === 0) appRootWasInert = appRoot.inert;
      inertModalCount += 1;
      appRoot.inert = true;
      if (!nativeContent) changeBlockingDialogCount(1);
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (backdrop.inert) return;
      // Native terminal keys never enter the DOM. Only manage this dialog's
      // web controls; a nested dialog or terminal search owns its own Escape.
      if (nativeContent) {
        if (!(event.target instanceof Element) ||
            event.target.closest("[role='dialog']") !== dialog) return;
        // Search owns Escape from every control, but Tab still belongs to
        // the modal focus boundary (including the last search button).
        if (event.key === "Escape" && event.target.closest("[role='search']")) return;
      }
      if (event.key === "Escape" && !dismissDisabledRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onDismissRef.current?.();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements(backdrop);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (
        event.shiftKey &&
        (document.activeElement === first || !backdrop.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      if (appRoot) {
        inertModalCount = Math.max(0, inertModalCount - 1);
        if (inertModalCount === 0) appRoot.inert = appRootWasInert;
        if (!nativeContent) changeBlockingDialogCount(-1);
      }
      const target = restoreFocusRef.current;
      // WKWebView retains its last DOM activeElement while Ghostty owns the
      // keyboard. Native-content hosts restore their own native/search focus;
      // reviving that stale editor here would steal it from the terminal.
      if (!nativeContent && target instanceof HTMLElement && target.isConnected) target.focus();
    };
  }, [backdropRef, inertAppRoot, nativeContent]);

  useEffect(() => {
    if (!nativeContent) return claimNativeTerminalPointerForWebOverlay();
  }, [nativeContent]);
}

export interface DialogBackdropProps extends HTMLAttributes<HTMLDivElement> {
  onDismiss?: () => void;
  dismissDisabled?: boolean;
  inertAppRoot?: boolean;
  /** The dialog contains an interactive native surface beneath WebKit. */
  nativeContent?: boolean;
}

export const DialogBackdrop = forwardRef<HTMLDivElement, DialogBackdropProps>(
  function DialogBackdrop(
    { onDismiss, dismissDisabled = false, inertAppRoot = false, nativeContent = false, className, onMouseDown, ...props },
    forwardedRef,
  ) {
    const backdropRef = useRef<HTMLDivElement | null>(null);
    useModalLifecycle(backdropRef, onDismiss, dismissDisabled, inertAppRoot, nativeContent);
    const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
      onMouseDown?.(event);
      if (!event.defaultPrevented && event.target === event.currentTarget && !dismissDisabled) {
        onDismiss?.();
      }
    };
    return (
      <DialogContext.Provider value={{ onDismiss, dismissDisabled }}>
        <div
          {...props}
          ref={(element) => {
            backdropRef.current = element;
            assignRef(forwardedRef, element);
          }}
          role="presentation"
          className={classNames("confirm-dialog-backdrop", className)}
          onMouseDown={handleMouseDown}
        />
      </DialogContext.Provider>
    );
  },
);

export interface DialogRootProps extends Omit<DialogBackdropProps, "inertAppRoot"> {
  open?: boolean;
  children: ReactNode;
  portalTarget?: Element | null;
  inertAppRoot?: boolean;
}

export function DialogRoot({
  open = true,
  children,
  portalTarget,
  inertAppRoot,
  ...props
}: DialogRootProps) {
  if (!open || typeof document === "undefined") return null;
  const target = portalTarget ?? document.body;
  return createPortal(
    <DialogBackdrop {...props} inertAppRoot={inertAppRoot ?? target === document.body}>
      {children}
    </DialogBackdrop>,
    target,
  );
}

interface SharedDialogProps {
  onDismiss?: () => void;
  dismissDisabled?: boolean;
}

function handleDialogKeyDown<ElementType extends HTMLElement>(
  event: KeyboardEvent<ElementType>,
  onKeyDown: ((event: KeyboardEvent<ElementType>) => void) | undefined,
  onDismiss: (() => void) | undefined,
  dismissDisabled: boolean,
) {
  onKeyDown?.(event);
  if (!event.defaultPrevented && event.key === "Escape" && !dismissDisabled) {
    event.preventDefault();
    event.stopPropagation();
    onDismiss?.();
  }
}

export interface DialogProps extends HTMLAttributes<HTMLDivElement>, SharedDialogProps {
  variant?: "default" | "media";
}

export const Dialog = forwardRef<HTMLDivElement, DialogProps>(function Dialog(
  {
    onDismiss,
    dismissDisabled,
    className,
    onKeyDown,
    role = "dialog",
    variant = "default",
    ...props
  },
  ref,
) {
  const context = useContext(DialogContext);
  const dismiss = onDismiss ?? context?.onDismiss;
  const blocked = dismissDisabled ?? context?.dismissDisabled ?? false;
  return (
    <div
      {...props}
      ref={ref}
      role={role}
      aria-modal="true"
      className={classNames(
        "confirm-dialog",
        variant === "media" && "confirm-dialog--media",
        className,
      )}
      onKeyDown={(event) => handleDialogKeyDown(event, onKeyDown, dismiss, blocked)}
    />
  );
});

export interface DialogFormProps extends FormHTMLAttributes<HTMLFormElement>, SharedDialogProps {}

export const DialogForm = forwardRef<HTMLFormElement, DialogFormProps>(function DialogForm(
  { onDismiss, dismissDisabled, className, onKeyDown, role = "dialog", ...props },
  ref,
) {
  const context = useContext(DialogContext);
  const dismiss = onDismiss ?? context?.onDismiss;
  const blocked = dismissDisabled ?? context?.dismissDisabled ?? false;
  return (
    <form
      {...props}
      ref={ref}
      role={role}
      aria-modal="true"
      className={classNames("confirm-dialog", className)}
      onKeyDown={(event) => handleDialogKeyDown(event, onKeyDown, dismiss, blocked)}
    />
  );
});

export const DialogTitle = forwardRef<HTMLHeadingElement, HTMLAttributes<HTMLHeadingElement>>(
  function DialogTitle({ className, ...props }, ref) {
    return <h2 {...props} ref={ref} className={className} />;
  },
);

export const DialogActions = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function DialogActions({ className, ...props }, ref) {
    return <div {...props} ref={ref} className={classNames("confirm-dialog-actions", className)} />;
  },
);
