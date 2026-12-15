import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import {
  browserOpenLocalPath,
  browserOpenLocalPathExternal,
  browserRevealLocalPath,
} from "../../../lib/api";

// The workspace banner outlives the preview attempt. Retrying via Command-click
// or the menu should clear that warning and ignore a late preview rejection.
export function useLocalLinkAction(setError: Dispatch<SetStateAction<string | null>>) {
  const latest = useRef(0);
  const lastError = useRef<string | null>(null);
  return useCallback(async (paneId: string, path: string, action: "preview" | "defaultApp" | "reveal", messageCwd?: string) => {
    const request = ++latest.current;
    const previous = lastError.current;
    if (previous !== null) {
      setError((current) => current === previous ? null : current);
      lastError.current = null;
    }
    try {
      if (action === "defaultApp") return await browserOpenLocalPathExternal(paneId, path);
      if (action === "reveal") return await browserRevealLocalPath(paneId, path);
      const result = await browserOpenLocalPath(paneId, path, undefined, messageCwd);
      if (request === latest.current) return result;
    } catch (err) {
      if (request !== latest.current) return;
      const message = err instanceof Error ? err.message : String(err);
      lastError.current = message;
      setError(message);
    }
  }, [setError]);
}
