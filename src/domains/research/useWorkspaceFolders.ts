import { waitForPaintedFrame } from "../../lib/paint";
import { useCallback } from "react";
import type { SetStateAction, Dispatch } from "react";
import {
  createResearchWorkspaceWithFolder,
  moveResearchWorkspaceWithFolder,
  revealResearchWorkspace,
} from "../../lib/api";
import type { GroupInfo } from "../../types";

type WorkspaceFoldersOptions = {
  setGroups: Dispatch<SetStateAction<GroupInfo[]>>;
  setError: (error: string | null) => void;
  setFolderPickerStatus: (status: string | null) => void;
  refreshResearchNavigation: () => Promise<unknown>;
};

export function useWorkspaceFolders({
  setGroups, setError, setFolderPickerStatus, refreshResearchNavigation,
}: WorkspaceFoldersOptions) {
  const chooseResearchWorkspaceFolder = useCallback(async (): Promise<GroupInfo | null> => {
    setError(null);
    setFolderPickerStatus("Opening folder picker…");
    try {
      await waitForPaintedFrame();
      const workspace = await createResearchWorkspaceWithFolder();
      if (workspace) {
        setGroups((current) =>
          current.some((group) => group.id === workspace.id) ? current : [...current, workspace],
        );
        void refreshResearchNavigation().catch(() => undefined);
      }
      return workspace;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setFolderPickerStatus(null);
    }
  }, [refreshResearchNavigation]);
  const openResearchWorkspaceFolder = useCallback(async (workspace: GroupInfo) => {
    setError(null);
    try {
      await revealResearchWorkspace(workspace.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  const moveResearchWorkspaceFolder = useCallback(async (workspace: GroupInfo) => {
    setError(null);
    setFolderPickerStatus("Opening folder picker…");
    try {
      await waitForPaintedFrame();
      const updated = await moveResearchWorkspaceWithFolder(workspace.id);
      if (updated) {
        setGroups((current) =>
          current.map((group) => (group.id === updated.id ? updated : group)),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFolderPickerStatus(null);
    }
  }, []);

  return {
    chooseResearchWorkspaceFolder, openResearchWorkspaceFolder, moveResearchWorkspaceFolder,
  };
}
