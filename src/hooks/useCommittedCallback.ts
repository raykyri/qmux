import { useCallback, useLayoutEffect, useRef } from "react";

// Stable identity for callbacks passed through memoized rows and native hosts.
// An interrupted render must never expose its closures to a live event.
export function useCommittedCallback<Args extends unknown[], R>(callback: (...args: Args) => R) {
  const ref = useRef(callback);
  useLayoutEffect(() => {
    ref.current = callback;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}
