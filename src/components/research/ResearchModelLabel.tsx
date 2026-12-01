import { FileText } from "lucide-react";
import type { ResearchNodeKind } from "../../types";
import { researchFeedModelLabel } from "../../lib/researchFeed";

export type ResearchAdapterIconLookup = (
  adapterId: string,
) => { src: string; className?: string } | undefined;

/** Adapter icon and model name, leading the meta line under an answer. Feed
 * items and pages both render this component, so the line reads the same in
 * both places. Callers pass the icon lookup (see adapterIconFor), so this
 * module imports no image assets. */
export default function ResearchModelLabel({
  kind,
  adapter,
  model,
  iconFor,
}: {
  kind?: ResearchNodeKind;
  adapter?: string | null;
  model?: string | null;
  iconFor?: ResearchAdapterIconLookup;
}) {
  const label = researchFeedModelLabel({ kind, adapter, model });
  const adapterId = adapter?.trim();
  const icon = kind !== "document" && adapterId ? iconFor?.(adapterId) : undefined;
  return (
    <span className="research-model-label" title={label}>
      {kind === "document" ? (
        <FileText size={13} className="research-model-kind-icon" aria-hidden="true" />
      ) : icon ? (
        <img
          src={icon.src}
          alt=""
          aria-hidden="true"
          className={["research-model-icon", icon.className].filter(Boolean).join(" ")}
        />
      ) : null}
      <span>{label}</span>
    </span>
  );
}
