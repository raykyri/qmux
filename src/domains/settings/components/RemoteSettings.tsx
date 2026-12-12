import type { useRemoteSettings } from "../../../hooks/useRemoteSettings";
import RemoteSettingsForm, { RemoteProbeStatus } from "../../../components/RemoteSettingsForm";
import { ChevronDown, Globe, Plus } from "lucide-react";
import { SettingsGroup, SettingsLiteral, SettingsSearchable } from "../../../components/ui";
import { remoteSettingsDraft } from "../../../lib/remoteSettings";
import type { RuntimeConfig } from "../../../types";

type RemoteSettingsProps = {
  config: RuntimeConfig | null;
  remoteSettings: ReturnType<typeof useRemoteSettings>;
  sshConfigAliases: string[];
  sshConfigAliasesLoading: boolean;
  sshConfigAliasesError: string | null;
  availableSshConfigAliases: string[];
  refreshSshConfigAliases: () => Promise<void>;
};

export function RemoteSettings({
  config, remoteSettings, sshConfigAliases, sshConfigAliasesLoading, sshConfigAliasesError,
  availableSshConfigAliases, refreshSshConfigAliases,
}: RemoteSettingsProps) {
  const {
    expandedSettingsRemoteId, remoteAddMenuOpen, setRemoteAddMenuOpen, remoteAddMenuRef,
    remoteAddMenuButtonRef, remoteSettingsDraftState, remoteSettingsDraftIsNew,
    remoteSettingsSaving, remoteSettingsError, remoteProbeLoadingId, beginAddingRemote,
    beginAddingRemoteFromSshAlias, beginCopyingRemote, toggleRemoteSettings, testRemoteSettings,
  } = remoteSettings;

  return (
    <SettingsGroup bare>
      <SettingsSearchable
        searchText={`remote machines ssh host server tmux connection add ${(
          config?.remotes ?? []
        )
          .map((remote) => `${remote.label} ${remote.host}`)
          .join(" ")}`}
      >
        <div className="settings-list-bar">
          <p>Add a machine from your SSH config or by host name.</p>
          <div className="settings-remote-add-group" ref={remoteAddMenuRef}>
            <button
              type="button"
              className="control-button settings-remote-add settings-remote-add-main"
              disabled={remoteSettingsSaving || remoteSettingsDraftIsNew}
              onClick={() => {
                setRemoteAddMenuOpen(false);
                beginAddingRemote();
              }}
            >
              <Plus size={13} aria-hidden="true" />
              Add remote
            </button>
            <button
              ref={remoteAddMenuButtonRef}
              type="button"
              className="control-button settings-remote-add settings-remote-add-menu-button"
              disabled={remoteSettingsSaving || remoteSettingsDraftIsNew}
              aria-label="Add remote options"
              aria-haspopup="menu"
              aria-expanded={remoteAddMenuOpen}
              aria-controls="settings-remote-add-menu"
              onClick={() => {
                const opening = !remoteAddMenuOpen;
                setRemoteAddMenuOpen(opening);
                if (opening && !sshConfigAliasesLoading) {
                  void refreshSshConfigAliases();
                }
              }}
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
            {remoteAddMenuOpen ? (
              <div
                id="settings-remote-add-menu"
                className="popover-surface popover-surface--context settings-remote-add-menu"
                role="menu"
                aria-label="Add remote options"
              >
                <div className="group-context-actions">
                  <button
                    type="button"
                    role="menuitem"
                    className="control-button"
                    autoFocus
                    onClick={() => {
                      setRemoteAddMenuOpen(false);
                      beginAddingRemote();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>Add manually</span>
                  </button>
                  <div className="context-menu-divider" role="separator" />
                  <div className="settings-remote-add-menu-label" role="presentation">
                    From SSH config
                  </div>
                  <div
                    className="settings-remote-add-menu-aliases"
                    role="group"
                    aria-label="From SSH config"
                  >
                    {availableSshConfigAliases.map((alias) => (
                      <button
                        type="button"
                        role="menuitem"
                        className="control-button"
                        key={alias}
                        onClick={() => {
                          setRemoteAddMenuOpen(false);
                          beginAddingRemoteFromSshAlias(alias);
                        }}
                      >
                        <Globe size={13} aria-hidden="true" />
                        <span title={alias}>{alias}</span>
                      </button>
                    ))}
                    {availableSshConfigAliases.length === 0 ? (
                      <div
                        className="settings-remote-add-menu-empty"
                        role="menuitem"
                        aria-disabled="true"
                        aria-live="polite"
                        title={sshConfigAliasesError ?? undefined}
                      >
                        {sshConfigAliasesLoading
                          ? "Loading SSH hosts…"
                          : sshConfigAliasesError
                            ? "Couldn’t load SSH config"
                            : sshConfigAliases.length > 0
                              ? "All SSH hosts are already added"
                              : "No SSH hosts found"}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
        <div className="settings-agent-list settings-remote-list">
          {remoteSettingsDraftIsNew && remoteSettingsDraftState ? (
            <section className="settings-agent-card settings-remote-card">
              <div className="settings-remote-new-heading">
                <Globe size={16} aria-hidden="true" />
                <strong>New remote</strong>
              </div>
              <RemoteSettingsForm
                controller={remoteSettings}
                remotes={config?.remotes ?? []}
                sshConfigAliases={sshConfigAliases}
              />
            </section>
          ) : null}
          {(config?.remotes ?? []).map((remote) => {
            const isExpanded = expandedSettingsRemoteId === remote.id;
            const safeRemoteId = encodeURIComponent(remote.id);
            const summaryId = `settings-remote-summary-${safeRemoteId}`;
            const detailsId = `settings-remote-details-${safeRemoteId}`;
            return (
              <section className="settings-agent-card settings-remote-card" key={remote.id}>
                <button
                  id={summaryId}
                  type="button"
                  className="settings-agent-summary settings-remote-summary"
                  aria-expanded={isExpanded}
                  aria-controls={detailsId}
                  onClick={() => toggleRemoteSettings(remote)}
                >
                  <ChevronDown
                    size={13}
                    className={`settings-agent-chevron${isExpanded ? " is-open" : ""}`}
                    aria-hidden="true"
                  />
                  <Globe size={16} className="settings-remote-icon" aria-hidden="true" />
                  <span className="settings-agent-identity">
                    <strong>{remote.label}</strong>
                    <span className="settings-agent-summary-meta">{remote.host}</span>
                  </span>
                  <span className="settings-remote-source">
                    {remote.source === "config" ? "Config file" : "Saved"}
                  </span>
                </button>
                {isExpanded ? (
                  <div id={detailsId} role="region" aria-labelledby={summaryId}>
                    {remote.source === "preferences" ? (
                      <RemoteSettingsForm
                        controller={remoteSettings}
                        remotes={config?.remotes ?? []}
                        sshConfigAliases={sshConfigAliases}
                      />
                    ) : (
                      <div className="settings-remote-detail settings-remote-readonly">
                        <dl className="settings-agent-details">
                          <div>
                            <dt>ID</dt>
                            <dd>{remote.id}</dd>
                          </div>
                          <div>
                            <dt>Multiplexer</dt>
                            <dd>{remote.multiplexer}</dd>
                          </div>
                          <div>
                            <dt>Workspace root</dt>
                            <dd>{remote.workspaceRoot ?? "Default"}</dd>
                          </div>
                          <div>
                            <dt>qmux CLI</dt>
                            <dd>{remote.qmuxCli ?? "qmux-cli"}</dd>
                          </div>
                        </dl>
                        {remoteSettingsError ? (
                          <p className="settings-agent-error" role="alert">
                            {remoteSettingsError}
                          </p>
                        ) : null}
                        <RemoteProbeStatus controller={remoteSettings} probeKey={remote.id} />
                        <div className="settings-remote-actions">
                          <button
                            type="button"
                            className="control-button settings-remote-test"
                            disabled={remoteProbeLoadingId === remote.id}
                            onClick={() => void testRemoteSettings(remoteSettingsDraft(remote))}
                          >
                            {remoteProbeLoadingId === remote.id ? "Testing…" : "Test connection"}
                          </button>
                          <button
                            type="button"
                            className="control-button"
                            disabled={remoteProbeLoadingId === remote.id}
                            onClick={() => beginCopyingRemote(remote)}
                          >
                            Copy to my remotes
                          </button>
                        </div>
                        <p className="settings-hint">
                          This remote is configured in{" "}
                          <SettingsLiteral>qmux.config.json</SettingsLiteral>. Edit the file
                          to change it, or save a copy to edit here.
                        </p>
                      </div>
                    )}
                  </div>
                ) : null}
              </section>
            );
          })}
          {(config?.remotes?.length ?? 0) === 0 && !remoteSettingsDraftIsNew ? (
            <div className="settings-remote-empty">
              <Globe size={22} aria-hidden="true" />
              <span>Add a remote machine to open tabs on it.</span>
            </div>
          ) : null}
        </div>
      </SettingsSearchable>
    </SettingsGroup>
  );
}
