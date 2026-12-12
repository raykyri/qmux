import { type PaneLayoutItem } from "../../lib/paneTree";

export function toggledPaneRecord(current: Record<string, boolean>, paneId: string) {
  const next = { ...current };
  if (next[paneId]) {
    delete next[paneId];
  } else {
    next[paneId] = true;
  }
  return next;
}

export function paneRecordWithFlag(
  current: Record<string, boolean>,
  paneId: string,
  expanded: boolean,
) {
  if (expanded) {
    return current[paneId] ? current : { ...current, [paneId]: true };
  }
  if (!current[paneId]) {
    return current;
  }
  const next = { ...current };
  delete next[paneId];
  return next;
}

export function sameLayout(a: PaneLayoutItem[], b: PaneLayoutItem[]) {
  return (
    a.length === b.length &&
    a.every((item, index) => item.paneId === b[index].paneId)
  );
}

export function sameStringList(a: string[], b: string[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}
