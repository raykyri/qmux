// Shorten a display path to fit the narrow sidebar button, preserving the final
// folder name (the most useful part) and the leading anchor while collapsing the
// middle to "…". CSS ellipsis is a last-resort safety net; this keeps the tail
// visible, which left-side CSS truncation would hide.
export function middleTruncatePath(label: string, maxChars = 32): string {
  if (label.length <= maxChars) {
    return label;
  }
  const segments = label.split("/");
  const tail = segments.pop() || segments.pop() || label;
  const head = segments.shift() ?? "";
  const candidate = head ? `${head}/…/${tail}` : `…/${tail}`;
  if (candidate.length <= maxChars) {
    return candidate;
  }
  // Even the final segment alone overflows: clip it from the left so its end shows.
  return `…${tail.slice(-Math.max(4, maxChars - 1))}`;
}
