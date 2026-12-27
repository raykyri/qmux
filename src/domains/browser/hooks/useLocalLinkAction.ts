import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  browserConfirmLocalPreview,
  browserOpenLocalPath,
  browserOpenLocalPathExternal,
  browserRevealLocalPath,
  browserOpenTerminalPath,
} from "../../../lib/api";

// The workspace banner outlives the preview attempt. Retrying via Command-click
// or the menu should clear that warning and ignore a late preview rejection.
export function useLocalLinkAction(setError: Dispatch<SetStateAction<string | null>>) {
  const latest = useRef(0);
  const lastError = useRef<string | null>(null);
  const [outsideFile, setOutsideFile] = useState<{
    paneId: string; path: string; folder: string | null; artifactId?: string;
  } | null>(null);
  const runLocalLinkAction = useCallback(async (
    paneId: string,
    path: string,
    action: "preview" | "terminal" | "defaultApp" | "reveal" | { confirm: true; folder?: string },
    messageCwd?: string,
    artifactId?: string,
  ) => {
    const request = ++latest.current;
    const previous = lastError.current;
    if (previous !== null) {
      setError((current) => current === previous ? null : current);
      lastError.current = null;
    }
    try {
      if (action === "defaultApp") return await browserOpenLocalPathExternal(paneId, path, messageCwd);
      if (action === "reveal") return await browserRevealLocalPath(paneId, path, messageCwd);
      if (typeof action === "object") return await browserConfirmLocalPreview(paneId, path, action.folder, artifactId);
      const result = action === "terminal"
        ? await browserOpenTerminalPath(paneId, path)
        : await browserOpenLocalPath(paneId, path, artifactId, messageCwd);
      if (request !== latest.current) return;
      if (result.disposition === "outsidePreviewFolders") {
        setOutsideFile({ paneId, path: result.path, folder: result.folder, artifactId });
        return;
      }
      return result;
    } catch (err) {
      if (request !== latest.current) return;
      const message = err instanceof Error ? err.message : String(err);
      lastError.current = message;
      setError(message);
    }
  }, [setError]);

  const outsidePreviewDialog = outsideFile && {
    path: outsideFile.path,
    folder: outsideFile.folder,
    onDismiss: () => setOutsideFile(null),
    onAction: (action: "defaultApp" | "reveal" | "preview", remember = false) => {
      setOutsideFile(null);
      const { paneId, path, folder, artifactId } = outsideFile;
      void runLocalLinkAction(paneId, path, action === "preview"
        ? { confirm: true, folder: remember && folder ? folder : undefined }
        : action, undefined, artifactId);
    },
  };
  return { runLocalLinkAction, outsidePreviewDialog };
}
