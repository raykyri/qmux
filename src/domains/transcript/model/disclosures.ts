import { createContext, useContext, useLayoutEffect, useState } from "react";
import { samePayload } from "../../../lib/turnTimeline";

// Scope the few open disclosures to a mounted pane. Store their identifying
// content as well as their position because a reset may reuse positional IDs.
export type DisclosureStore = Map<string, Map<string, unknown>>;
export const DisclosureContext = createContext<{ store: DisclosureStore; row: string } | null>(
  null,
);
export const BlockIndex = createContext(0);

export function useDisclosure(id: string, content: unknown) {
  const scope = useContext(DisclosureContext);
  const key = useContext(BlockIndex) + ":" + id;
  const [state, setState] = useState(() => {
    const entries = scope?.store.get(scope.row);
    return { content, open: !!entries?.has(key) && samePayload(entries.get(key), content) };
  });
  const open = state.open && samePayload(state.content, content);
  if (state.open && !open) setState({ content, open: false });
  useLayoutEffect(() => {
    if (!scope) return;
    const { store, row } = scope;
    const entries = store.get(row);
    if (open) {
      const values = entries ?? new Map<string, unknown>();
      values.set(key, content);
      store.set(row, values);
    } else if (entries) {
      entries.delete(key);
      if (!entries.size) store.delete(row);
    }
  }, [scope, key, open, content]);
  return [open, (value: boolean) => setState({ content, open: value })] as const;
}
