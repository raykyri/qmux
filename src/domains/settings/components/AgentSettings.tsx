import type { useAdapterReadiness } from "../../../hooks/useAdapterReadiness";
import { unknownErrorMessage } from "../../../lib/errors";
import type { SetStateAction, Dispatch } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { ADAPTER_ICON_BY_ID, adapterIconClassName } from "../../../lib/adapterIcons";
import { writeClipboardText } from "../../../lib/clipboard";
import { adapterReadinessLabel, readyAdaptersFirst } from "../../../lib/adapterReadiness";
import {
  SettingsGroup,
  SettingsLiteral,
  SettingsSearchable,
  SettingsStatus,
} from "../../../components/ui";
import { openExternalUrl } from "../../../lib/api";
import type { AgentAdapterMetadata, RuntimeConfig } from "../../../types";

function settingsAgentResearchSummary(adapter: AgentAdapterMetadata): string | null {
  if (!adapter.supportsResearch) {
    return null;
  }
  switch (adapter.researchReadiness) {
    case "ready":
      return "Research ready";
    case "missing":
      return "Research unavailable";
    case "needsAuth":
      return "Research sign-in needed";
    case "unsupportedVersion":
      return "Research needs update";
    case "error":
      return "Research needs attention";
  }
}

type AgentSettingsProps = {
  config: RuntimeConfig | null;
  expandedSettingsAgentIds: Set<string>;
  setExpandedSettingsAgentIds: Dispatch<SetStateAction<Set<string>>>;
  showAppToast: (message: string, tone?: "normal" | "warning") => void;
  adapterProbeLoading: boolean;
  adapterProbeError: string | null;
  setAdapterProbeError: Dispatch<SetStateAction<string | null>>;
  refreshAdapterReadiness: ReturnType<typeof useAdapterReadiness>["refreshAdapterReadiness"];
};

export function AgentSettings({
  config, expandedSettingsAgentIds, setExpandedSettingsAgentIds, showAppToast,
  adapterProbeLoading, adapterProbeError, setAdapterProbeError, refreshAdapterReadiness,
}: AgentSettingsProps) {
  return (
    <SettingsGroup bare>
      <SettingsSearchable
        searchText={`agent providers cli binary version install sign in login update ${(
          config?.adapters ?? []
        )
          .map((adapter) => adapter.label)
          .join(" ")}`}
      >
        <div className="settings-list-bar">
          <p>qmux uses your coding agent subscriptions.</p>
          <button
            type="button"
            className="control-button"
            disabled={adapterProbeLoading}
            onClick={() =>
              void refreshAdapterReadiness({ force: true }).catch(() => undefined)
            }
          >
            <RefreshCw
              size={13}
              className={adapterProbeLoading ? "is-spinning" : undefined}
              aria-hidden="true"
            />
            {adapterProbeLoading ? "Checking…" : "Check again"}
          </button>
        </div>
        {adapterProbeError ? (
          <p className="settings-agent-error" role="alert">
            {adapterProbeError}
          </p>
        ) : null}
        <div className="settings-agent-list">
          {readyAdaptersFirst(config?.adapters ?? []).map((adapter) => {
            const isExpanded = expandedSettingsAgentIds.has(adapter.instanceId);
            const researchSummary = settingsAgentResearchSummary(adapter);
            const safeInstanceId = encodeURIComponent(adapter.instanceId);
            const summaryId = `settings-agent-summary-${safeInstanceId}`;
            const detailsId = `settings-agent-details-${safeInstanceId}`;
            return (
              <section
                className="settings-agent-card"
                key={adapter.instanceId}
                title={`${adapter.target.label} · ${adapter.instanceId}`}
              >
                <button
                  id={summaryId}
                  type="button"
                  className="settings-agent-summary"
                  aria-expanded={isExpanded}
                  aria-controls={detailsId}
                  onClick={() => {
                    setExpandedSettingsAgentIds((current) => {
                      const next = new Set(current);
                      if (next.has(adapter.instanceId)) {
                        next.delete(adapter.instanceId);
                      } else {
                        next.add(adapter.instanceId);
                      }
                      return next;
                    });
                  }}
                >
                  <ChevronDown
                    size={13}
                    className={`settings-agent-chevron${isExpanded ? " is-open" : ""}`}
                    aria-hidden="true"
                  />
                  <img
                    src={ADAPTER_ICON_BY_ID[adapter.id]}
                    className={`settings-agent-icon ${adapterIconClassName(adapter.id)}`}
                    alt=""
                    aria-hidden="true"
                  />
                  <span className="settings-agent-identity">
                    <strong>{adapter.label}</strong>
                    <span className="settings-agent-summary-meta">
                      {adapter.version ?? (adapter.resolvedBinary ? "Checking…" : "Not found")}
                      {researchSummary ? ` · ${researchSummary}` : null}
                    </span>
                  </span>
                  <SettingsStatus
                    tone={
                      adapter.readiness === "ready"
                        ? "ok"
                        : adapter.readiness === "missing"
                          ? "neutral"
                          : "warning"
                    }
                  >
                    {adapterReadinessLabel(adapter)}
                  </SettingsStatus>
                </button>
                {isExpanded ? (
                  <div
                    id={detailsId}
                    className="settings-agent-detail"
                    role="region"
                    aria-labelledby={summaryId}
                  >
                    <dl className="settings-agent-details">
                      <div>
                        <dt>Binary</dt>
                        <dd title={adapter.resolvedBinary ?? adapter.configuredBinary}>
                          {adapter.resolvedBinary ?? adapter.configuredBinary}
                        </dd>
                      </div>
                      <div>
                        <dt>Checked</dt>
                        <dd>
                          {adapter.checkedAt
                            ? new Date(adapter.checkedAt).toLocaleTimeString([], {
                                hour: "numeric",
                                minute: "2-digit",
                              })
                            : "Not yet"}
                        </dd>
                      </div>
                    </dl>
                    {adapter.message ? (
                      <p className="settings-agent-message">{adapter.message}</p>
                    ) : null}
                    <div className="settings-agent-actions">
                      {adapter.updateCommand &&
                      (adapter.readiness === "unsupportedVersion" ||
                        adapter.researchReadiness === "unsupportedVersion") ? (
                        <button
                          type="button"
                          className="control-button"
                          onClick={() => {
                            void writeClipboardText(adapter.updateCommand ?? "");
                            showAppToast("Update command copied");
                          }}
                        >
                          Copy update command
                        </button>
                      ) : null}
                      {adapter.loginCommand && adapter.readiness === "needsAuth" ? (
                        <button
                          type="button"
                          className="control-button"
                          onClick={() => {
                            void writeClipboardText(adapter.loginCommand ?? "");
                            showAppToast("Sign-in command copied");
                          }}
                        >
                          Copy sign-in command
                        </button>
                      ) : null}
                      {adapter.installUrl ? (
                        <button
                          type="button"
                          className="control-button"
                          onClick={() => {
                            void openExternalUrl(adapter.installUrl ?? "").catch((err) => {
                              setAdapterProbeError(unknownErrorMessage(err));
                            });
                          }}
                        >
                          {adapter.readiness === "missing" ? "Install guide" : "Docs"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
        <p className="settings-list-foot">
          Set custom executable paths under{" "}
          <SettingsLiteral>adapters.*.binary</SettingsLiteral> in{" "}
          <SettingsLiteral>qmux.config.json</SettingsLiteral>.
        </p>
      </SettingsSearchable>
    </SettingsGroup>
  );
}
