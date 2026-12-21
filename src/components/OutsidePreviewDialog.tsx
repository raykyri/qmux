import { IS_MAC } from "../lib/appHelpers";
import { Button, Dialog, DialogActions, DialogRoot, DialogTitle } from "./ui";

interface OutsidePreviewDialogProps {
  path: string;
  onDismiss: () => void;
  onAction: (action: "defaultApp" | "reveal") => void;
}

export default function OutsidePreviewDialog({ path, onDismiss, onAction }: OutsidePreviewDialogProps) {
  return (
    <DialogRoot onDismiss={onDismiss}>
      <Dialog aria-labelledby="outside-preview-title" aria-describedby="outside-preview-path">
        <DialogTitle id="outside-preview-title">File outside this pane’s preview folders</DialogTitle>
        <p id="outside-preview-path" style={{ overflowWrap: "anywhere" }}>{path}</p>
        <DialogActions>
          <Button onClick={onDismiss}>Cancel</Button>
          <Button onClick={() => onAction("defaultApp")}>Open in default app</Button>
          <Button tone="primary" data-dialog-initial-focus onClick={() => onAction("reveal")}>
            {IS_MAC ? "Reveal in Finder" : "Reveal in file manager"}
          </Button>
        </DialogActions>
      </Dialog>
    </DialogRoot>
  );
}
