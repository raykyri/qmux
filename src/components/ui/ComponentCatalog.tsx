import ArtifactPreviewMode from "../ArtifactPreviewMode";
import type { ArtifactPreviewInfo } from "../../lib/artifactPreview";
import { Check, Copy, FolderOpen, Pencil, Trash2 } from "lucide-react";
import RemotePreviewStatus from "../RemotePreviewStatus";
import LinkContextMenu from "../LinkContextMenu";
import { useLayoutEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogActions,
  DialogRoot,
  DialogTitle,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuSectionLabel,
  MenuShortcut,
  Keycaps,
  NativeSelect,
  SegmentedControl,
  Select,
  SettingsGroup,
  SettingsLiteral,
  SettingsRow,
  SettingsSearchProvider,
  SettingsStatus,
  Switch,
  Textarea,
} from "./index";
import { LauncherSelect } from "../LauncherSelect";
import { APPEARANCE_OPTIONS, COLOR_THEME_OPTIONS } from "../../lib/settings";
import type { Appearance, ColorTheme } from "../../lib/settings";

const sectionStyle = {
  display: "grid",
  gap: 12,
  padding: 16,
  border: "1px solid var(--surface-divider)",
  borderRadius: "var(--radius-lg)",
  background: "var(--panel-bg)",
};

export default function ComponentCatalog() {
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [previewInfo, setPreviewInfo] = useState<ArtifactPreviewInfo>({
    source: "/Users/you/project/interactive-mock/index.html", folder: "~/project/interactive-mock",
    settings: { staticSite: false, allowJson: false, allowNetwork: false },
    remembered: false, blockedAssets: 6, networkBlocked: true,
  });
  const [selectValue, setSelectValue] = useState("current");
  const [branchValue, setBranchValue] = useState("current");
  const [remoteMenu, setRemoteMenu] = useState<{x: number; y: number} | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [mediaOpen, setMediaOpen] = useState(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const [segment, setSegment] = useState<"ssh" | "sftp" | "rsync">("ssh");
  const [checkboxOn, setCheckboxOn] = useState(true);
  const [switchOn, setSwitchOn] = useState(true);
  const [presetOn, setPresetOn] = useState(true);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [launcherModel, setLauncherModel] = useState("fable");
  const [launcherEffort, setLauncherEffort] = useState("medium");
  // The catalog renders instead of <App/>, so nothing else sets the root
  // attributes the tokens key off. Drive them here so every component can be
  // reviewed in both appearances and both color themes.
  const [appearance, setAppearance] = useState<Appearance>("dark");
  const [colorTheme, setColorTheme] = useState<ColorTheme>("green-blob");
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.appearance = appearance;
    root.dataset.colorTheme = colorTheme;
  }, [appearance, colorTheme]);
  return (
    <main
      style={{
        minHeight: "100vh",
        padding: 24,
        background: "var(--workspace-bg)",
        color: "var(--text-primary)",
        fontFamily: "var(--font-ui)",
      }}
    >
      <div style={{ display: "grid", gap: 18, width: "min(760px, 100%)", margin: "0 auto" }}>
        <h1 style={{ margin: 0 }}>qmux UI components</h1>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Appearance</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <NativeSelect
              aria-label="Appearance"
              value={appearance}
              onChange={(event) => setAppearance(event.currentTarget.value as Appearance)}
            >
              {APPEARANCE_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Color theme"
              value={colorTheme}
              onChange={(event) => setColorTheme(event.currentTarget.value as ColorTheme)}
            >
              {COLOR_THEME_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </div>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Buttons</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button>Default</Button>
            <Button tone="primary">Primary</Button>
            <Button tone="danger">Danger</Button>
            <Button disabled>Disabled</Button>
            <Button tone="primary" disabled>
              Primary disabled
            </Button>
            <Button tone="danger" disabled>
              Danger disabled
            </Button>
            <Button variant="icon" aria-label="Icon button">
              •••
            </Button>
            <Button variant="link">Link button</Button>
          </div>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Fields</h2>
          <Input aria-label="Text input" defaultValue="Text input" />
          <Textarea aria-label="Textarea" defaultValue="Textarea" rows={3} />
          <NativeSelect aria-label="Native select" defaultValue="one">
            <option value="one">Native option one</option>
            <option value="two">Native option two</option>
          </NativeSelect>
          <Select
            ariaLabel="Custom select"
            value={selectValue}
            onChange={setSelectValue}
            options={[
              { value: "current", label: "Current commit (new branch)" },
              { value: "main", label: "main", group: "Local branches" },
              { value: "review", label: "review — checked out", group: "Local branches" },
              { value: "origin/main", label: "origin/main", group: "Remote branches" },
              { value: "loading", label: "Loading branches…", disabled: true },
            ]}
          />
          <Select ariaLabel="Empty select" value="" options={[]} onChange={() => undefined} />
          <Select
            ariaLabel="Disabled select"
            disabled
            value="one"
            options={[{ value: "one", label: "Unavailable" }]}
            onChange={() => undefined}
          />
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Searchable select</h2>
          <p style={{ margin: 0, color: "var(--text-secondary)" }}>
            Type any part of a branch name, then use arrows and Enter. Escape cancels;
            Tab moves to the next field. Try “no-match” for the empty state.
          </p>
          <label htmlFor="catalog-branch">Start at</label>
          <Select
            id="catalog-branch"
            searchable
            searchPlaceholder="Search branches…"
            emptyMessage="No matching branches"
            value={branchValue}
            onChange={setBranchValue}
            options={[
              { value: "current", label: "Current commit (new branch)" },
              { value: "main", label: "main", group: "Local branches" },
              { value: "review", label: "fix/review — checked out", group: "Local branches" },
              { value: "unavailable", label: "Unavailable branch", disabled: true, group: "Local branches" },
              ...Array.from({ length: 20 }, (_, index) => ({
                value: `feature-${index}`,
                label: `feature/branch-${index}-with-a-long-descriptive-name-for-truncation`,
                group: "Local branches",
              })),
              { value: "origin/main", label: "origin/main", group: "Remote branches" },
            ]}
          />
          <Select searchable loading ariaLabel="Loading branches" value="" options={[]} onChange={() => undefined} />
          <Select searchable ariaLabel="No branches" value="" options={[]} onChange={() => undefined} />
          <Select searchable disabled ariaLabel="Disabled branch select" value="main"
            options={[{ value: "main", label: "main" }]} onChange={() => undefined} />
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Segmented control</h2>
          <SegmentedControl
            name="catalog-segment"
            aria-label="Segmented control"
            value={segment}
            onChange={setSegment}
            options={[
              { value: "ssh", label: "SSH" },
              { value: "sftp", label: "SFTP" },
              { value: "rsync", label: "Disabled option", disabled: true },
            ]}
          />
          <SegmentedControl
            name="catalog-segment-disabled"
            aria-label="Disabled segmented control"
            value="ssh"
            disabled
            onChange={() => undefined}
            options={[
              { value: "ssh", label: "SSH" },
              { value: "sftp", label: "SFTP" },
            ]}
          />
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Artifact preview mode</h2>
          <ArtifactPreviewMode info={previewInfo} open={previewOpen} onOpenChange={setPreviewOpen}
            busy={previewBusy} error={previewError ? "Preview source changed; reopen it first." : null}
            onApply={(settings, remembered) => { setPreviewInfo({ ...previewInfo, settings, remembered }); setPreviewOpen(false); }} />
          <label>Applying <Switch checked={previewBusy} onChange={setPreviewBusy} aria-label="Preview applying" /></label>
          <label>Error <Switch checked={previewError} onChange={setPreviewError} aria-label="Preview error" /></label>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Switch</h2>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14 }}>
            <Switch aria-label="On" checked={switchOn} onChange={setSwitchOn} />
            <Switch aria-label="Off" checked={false} onChange={() => undefined} />
            <Switch aria-label="Disabled on" checked disabled onChange={() => undefined} />
            <Switch aria-label="Disabled off" checked={false} disabled onChange={() => undefined} />
            <Keycaps accelerator="Option+Space" />
            <Keycaps accelerator="Control+Shift+Command+K" />
          </div>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Settings rows</h2>
          <Input
            aria-label="Filter settings rows"
            placeholder="Filter rows, e.g. “sound” or “code”"
            value={settingsQuery}
            onChange={(event) => setSettingsQuery(event.currentTarget.value)}
          />
          <SettingsSearchProvider query={settingsQuery}>
            <SettingsGroup title="Alerts">
              <SettingsRow
                label="Completion sound"
                labelFor="catalog-sound"
                hint="Plays when an agent finishes its queued work."
              >
                <NativeSelect id="catalog-sound" defaultValue="default">
                  <option value="default">Default</option>
                  <option value="chime">Chime</option>
                </NativeSelect>
              </SettingsRow>
              <SettingsRow
                label="Notifications"
                status={<SettingsStatus tone="attention">Off in System Settings</SettingsStatus>}
                hint={
                  <>
                    Shows notifications from <SettingsLiteral>qmux notify</SettingsLiteral> and <SettingsLiteral>qmux send</SettingsLiteral> in the background.
                  </>
                }
              />
            </SettingsGroup>
            <SettingsGroup title="Code mode">
              <SettingsRow
                label="Code mode"
                labelFor="catalog-code-mode"
                hint="Also sets the indented options below."
              >
                <Switch id="catalog-code-mode" checked={presetOn} onChange={setPresetOn} />
              </SettingsRow>
              <SettingsRow indent label="Show tool calls" labelFor="catalog-tool-calls">
                <Switch id="catalog-tool-calls" checked={presetOn} onChange={setPresetOn} />
              </SettingsRow>
              <SettingsRow
                indent
                disabled
                label="Show tab directories"
                labelFor="catalog-tab-dirs"
                hint="Disabled row."
              >
                <Switch id="catalog-tab-dirs" checked={false} disabled onChange={() => undefined} />
              </SettingsRow>
            </SettingsGroup>
            <SettingsGroup title="Research">
              <SettingsRow
                stacked
                label="Research instructions"
                labelFor="catalog-instructions"
                hint="Stacked row: the control spans the full width."
              >
                <Textarea id="catalog-instructions" rows={2} />
              </SettingsRow>
            </SettingsGroup>
          </SettingsSearchProvider>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Checkbox</h2>
          <p style={{ margin: 0, color: "var(--text-secondary)" }}>
            The shared box recipe from primitives.css. Feature sheets retune it through
            --checkbox-size and --checkbox-glyph-size; the transcript's GFM task lists use a 13px
            disabled variant.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                className="checkbox-control"
                checked={checkboxOn}
                onChange={(event) => setCheckboxOn(event.currentTarget.checked)}
              />
              <span>Checked</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input type="checkbox" className="checkbox-control" defaultChecked={false} />
              <span>Unchecked</span>
            </label>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                color: "var(--text-disabled)",
              }}
            >
              <input type="checkbox" className="checkbox-control" defaultChecked disabled />
              <span>Disabled</span>
            </label>
          </div>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Menu</h2>
          <Menu autoFocusFirst={false} style={{ position: "relative", width: 248 }}>
            <MenuSectionLabel>Actions</MenuSectionLabel>
            <MenuItem>
              <FolderOpen size={14} aria-hidden="true" />
              <span>Open</span>
              <MenuShortcut>⌘O</MenuShortcut>
            </MenuItem>
            <MenuItem selected>
              <Check size={14} className="menu-item-check" aria-hidden="true" />
              <span>Selected</span>
              <MenuShortcut>⌘S</MenuShortcut>
            </MenuItem>
            <MenuItem>
              <Pencil size={14} aria-hidden="true" />
              <span>Rename</span>
              <MenuShortcut>R</MenuShortcut>
            </MenuItem>
            <MenuItem disabled>
              <Copy size={14} aria-hidden="true" />
              <span>Disabled</span>
            </MenuItem>
            <MenuDivider />
            <MenuItem tone="danger">
              <Trash2 size={14} aria-hidden="true" />
              <span>Delete</span>
              <MenuShortcut>⌘W</MenuShortcut>
            </MenuItem>
          </Menu>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Remote file previews</h2>
          {["loading", "error", "unsupported", "cached"].map((state) => <RemotePreviewStatus key={state}
            preview={{ target: { paneId: "preview", transcript: "session", path: state === "unsupported" ? "/remote/reports.zip" : "/remote/report.html", fragment: "" },
              cachedOnly: state === "cached", bytes: 2048, total: 4096,
              error: state === "unsupported" ? "This file format cannot be previewed" : state === "error" ? "Remote host is unavailable" : null,
              cachedAvailable: state !== "loading", fetchedAt: state === "cached" ? 1700000000 : null,
              url: state === "cached" ? "about:blank" : null,
            }}
            onRetry={() => undefined} onCached={() => undefined} onCopy={() => undefined} onClose={() => undefined}
            onDownload={async () => {
              await new Promise((resolve) => setTimeout(resolve, 750));
              if (state === "error") throw new Error("Remote host is unavailable");
              return true;
            }} />)}
          <Button onClick={(event) => setRemoteMenu({ x: event.clientX, y: event.clientY })}>Remote link menu</Button>
          {remoteMenu ? <LinkContextMenu {...remoteMenu} canOpenInternal onOpenInternal={() => undefined}
            onOpenExternal={() => undefined} onClose={() => setRemoteMenu(null)}
            remoteActions={{ cachedAvailable: false, onCached: () => undefined, onCopy: () => undefined }} /> : null}
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Launcher select</h2>
          <p style={{ margin: 0, color: "var(--text-secondary)" }}>
            The closed trigger, and the same select with a submenu row: open it and press
            ArrowRight or Enter on “Effort” for the nested list, ArrowLeft or Escape to come back.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <LauncherSelect
              ariaLabel="Model"
              value={launcherModel}
              options={[
                { value: "fable", label: "Fable" },
                { value: "opus", label: "Opus" },
                { value: "sonnet", label: "Sonnet" },
                { value: "custom", label: "Custom", dividerBefore: true },
              ]}
              onChange={setLauncherModel}
              submenu={{
                label: "Effort",
                ariaLabel: "Reasoning effort",
                value: launcherEffort,
                options: [
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ],
                onChange: setLauncherEffort,
              }}
            />
            <LauncherSelect
              ariaLabel="Disabled model"
              value={launcherModel}
              options={[{ value: "fable", label: "Fable" }]}
              onChange={setLauncherModel}
              disabled
            />
          </div>
        </section>
        <section style={sectionStyle}>
          <h2 style={{ margin: 0 }}>Dialog</h2>
          <Button onClick={() => setDialogOpen(true)}>Open dialog</Button>
          <Button onClick={() => setNativeOpen(true)}>Native-content dialog</Button>
          <Button onClick={() => setMediaOpen(true)}>Open media dialog</Button>
        </section>
      </div>
      <DialogRoot nativeContent open={nativeOpen} onDismiss={() => setNativeOpen(false)}>
        <Dialog aria-label="Native-content dialog">
          <p>Native content owns its own keyboard and pointer events. Escape and Tab work in these web controls.</p>
          <Button onClick={() => setNativeOpen(false)}>Close</Button>
        </Dialog>
      </DialogRoot>
      <DialogRoot open={mediaOpen} onDismiss={() => setMediaOpen(false)}>
        <Dialog variant="media" aria-label="Media preview">
          <Button onClick={() => setMediaOpen(false)}>Close media preview</Button>
          <svg
            viewBox="0 0 100 100"
            width="240"
            height="240"
            aria-label="Example artwork"
            role="img"
          >
            <circle cx="50" cy="50" r="40" fill="currentColor" />
          </svg>
        </Dialog>
      </DialogRoot>
      <DialogRoot open={dialogOpen} onDismiss={() => setDialogOpen(false)}>
        <Dialog aria-labelledby="catalog-dialog-title">
          <DialogTitle id="catalog-dialog-title">Example dialog</DialogTitle>
          <p>Tab focus remains inside this surface and returns to the trigger when closed.</p>
          <label htmlFor="catalog-dialog-branch">Start at</label>
          <Select id="catalog-dialog-branch" searchable searchPlaceholder="Search branches…"
            value={branchValue} onChange={setBranchValue}
            options={[
              { value: "current", label: "Current commit (new branch)" },
              { value: "main", label: "main", group: "Local branches" },
              { value: "origin/main", label: "origin/main", group: "Remote branches" },
            ]} />
          <Input aria-label="Worktree name" placeholder="Worktree name" />
          <DialogActions>
            <Button onClick={() => setDialogOpen(false)}>Cancel</Button>
            <Button tone="primary" onClick={() => setDialogOpen(false)}>
              Confirm
            </Button>
          </DialogActions>
        </Dialog>
      </DialogRoot>
    </main>
  );
}
