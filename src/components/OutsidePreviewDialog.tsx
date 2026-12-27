import { useState } from "react";
import { IS_MAC } from "../lib/appHelpers";
import { Button, Dialog, DialogActions, DialogRoot, DialogTitle } from "./ui";

interface OutsidePreviewDialogProps {
  path: string;
  folder: string | null;
  onDismiss: () => void;
  onAction: (action: "defaultApp" | "reveal" | "preview", remember?: boolean) => void;
}

export default function OutsidePreviewDialog({ path, folder, onDismiss, onAction }: OutsidePreviewDialogProps) {
  const [remember, setRemember] = useState(false);
  return (
    <DialogRoot onDismiss={onDismiss}>
      <Dialog className="outside-preview-dialog" aria-labelledby="outside-preview-title" aria-describedby="outside-preview-path">
        <DialogTitle id="outside-preview-title">Preview a file outside this workspace?</DialogTitle>
        <p id="outside-preview-path"><bdi>{path}</bdi></p>
        {folder && (
          <label className="confirm-dialog-field-label">
            <input type="checkbox" className="checkbox-control" checked={remember}
              onChange={(event) => setRemember(event.currentTarget.checked)} />
            <span>Allow previews from <bdi>{folder}</bdi> until this pane closes</span>
          </label>
        )}
        <DialogActions>
          <Button onClick={onDismiss}>Cancel</Button>
          <Button onClick={() => onAction("defaultApp")}>Open in default app</Button>
          <Button onClick={() => onAction("reveal")}>
            {IS_MAC ? "Reveal in Finder" : "Reveal in file manager"}
          </Button>
          <Button tone="primary" data-dialog-initial-focus onClick={() => onAction("preview", remember)}>
            Preview
          </Button>
        </DialogActions>
      </Dialog>
    </DialogRoot>
  );
}
