import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Button,
  Dialog,
  DialogActions,
  DialogBackdrop,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuSectionLabel,
  MenuShortcut,
  NativeSelect,
  Select,
  Textarea,
  classNames,
} from "../src/components/ui";
import {
  firstEnabledIndex,
  lastEnabledIndex,
  nextEnabledIndex,
  nextTypeaheadQuery,
  typeaheadIndex,
} from "../src/components/ui/hooks/useListbox";
import {
  LAUNCHER_SUBMENU_VALUE,
  LauncherSelectSubmenuRow,
  launcherSelectNavOptions,
  launcherSubmenuKeyAction,
} from "../src/components/LauncherSelect";

test("classNames keeps only applicable component classes", () => {
  assert.equal(classNames("base", false, null, undefined, "active"), "base active");
});

test("button variants provide shared chrome, tone, and safe default types", () => {
  const markup = renderToStaticMarkup(
    createElement(
      "div",
      null,
      createElement(
        Button,
        { variant: "menu", size: "compact", className: "feature-action" },
        "Open",
      ),
      createElement(Button, { tone: "danger" }, "Delete"),
    ),
  );
  assert.match(markup, /type="button"/);
  assert.match(markup, /class="menu-item menu-item--compact feature-action"/);
  assert.match(markup, /class="control-button danger"/);
});

test("form controls compose the form-field primitive with feature classes", () => {
  const markup = renderToStaticMarkup(
    createElement(
      "div",
      null,
      createElement(Input, { className: "name-input", defaultValue: "Name" }),
      createElement(Textarea, { className: "body-input", defaultValue: "Body" }),
      createElement(
        NativeSelect,
        { className: "kind-select", defaultValue: "one" },
        createElement("option", { value: "one" }, "One"),
      ),
    ),
  );
  assert.match(markup, /class="form-field name-input"/);
  assert.match(markup, /class="form-field body-input"/);
  assert.match(markup, /class="form-field kind-select"/);
});

test("dialog and menu composition applies accessible shared structure", () => {
  const dialog = renderToStaticMarkup(
    createElement(
      DialogBackdrop,
      null,
      createElement(
        Dialog,
        { "aria-label": "Confirm action" },
        createElement(DialogActions, null, createElement(Button, null, "OK")),
      ),
    ),
  );
  assert.match(dialog, /class="confirm-dialog-backdrop"/);
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /class="confirm-dialog-actions"/);

  const menu = renderToStaticMarkup(
    createElement(
      Menu,
      null,
      createElement(MenuSectionLabel, null, "Actions"),
      createElement(
        MenuItem,
        { selected: true },
        "Selected",
        createElement(MenuShortcut, null, "⌘O"),
      ),
      createElement(MenuDivider, null),
      createElement(MenuItem, { tone: "danger" }, "Delete"),
    ),
  );
  assert.match(menu, /class="popover-surface popover-surface--context"/);
  assert.match(menu, /role="menu"/);
  assert.match(menu, /class="menu-section-label"/);
  assert.match(menu, /class="menu-item is-selected"/);
  assert.match(menu, /<kbd class="menu-shortcut">⌘O<\/kbd>/);
  assert.match(menu, /role="separator" class="menu-divider"/);
  assert.match(menu, /class="menu-item is-danger"/);
});

test("listbox navigation skips disabled options and wraps", () => {
  const options = [
    { value: "one", label: "One" },
    { value: "two", label: "Two", disabled: true },
    { value: "three", label: "Three" },
  ];
  assert.equal(firstEnabledIndex(options), 0);
  assert.equal(lastEnabledIndex(options), 2);
  assert.equal(nextEnabledIndex(options, 0, 1), 2);
  assert.equal(nextEnabledIndex(options, 2, 1), 0);
  assert.equal(nextEnabledIndex(options, 0, -1), 2);
  assert.equal(typeaheadIndex(options, 0, "th"), 2);
  assert.equal(typeaheadIndex(options, 2, "o"), 0);
  assert.equal(nextTypeaheadQuery("a", "a", 100), "a");
  assert.equal(nextTypeaheadQuery("a", "b", 100), "ab");
  assert.equal(nextTypeaheadQuery("ab", "c", 600), "c");
});

test("Select exposes valid fallback and empty combobox states", () => {
  const invalid = renderToStaticMarkup(
    createElement(Select, {
      id: "agent-select",
      value: "missing",
      placeholder: "Choose agent",
      options: [
        { value: "one", label: "One" },
        { value: "two", label: "Two", group: "Other" },
      ],
      onChange: () => undefined,
    }),
  );
  assert.match(invalid, /class="custom-select"/);
  assert.match(invalid, /role="combobox"/);
  assert.match(invalid, /aria-expanded="false"/);
  assert.match(invalid, />Choose agent</);
  assert.doesNotMatch(invalid, />One</);

  const empty = renderToStaticMarkup(
    createElement(Select, { value: "", options: [], onChange: () => undefined }),
  );
  assert.match(empty, /disabled=""/);
});

test("remote preview status exposes progress, failure recovery, and cached timestamps", async () => {
  const { default: RemotePreviewStatus } = await import("../src/components/RemotePreviewStatus");
  const preview = { target: { paneId: "p", transcript: "t", path: "report.pdf", fragment: "" }, cachedOnly: false, bytes: 1024, total: 2048, error: null, cachedAvailable: false, fetchedAt: null, url: null };
  const props = { onRetry() {}, onCached() {}, onCopy() {}, onClose() {} };
  const loading = renderToStaticMarkup(createElement(RemotePreviewStatus, { ...props, preview }));
  assert.match(loading, /aria-label="Remote file download"/u);
  assert.match(loading, />Cancel</u);
  const failed = renderToStaticMarkup(createElement(RemotePreviewStatus, { ...props, preview: { ...preview, error: "Disconnected", cachedAvailable: true } }));
  assert.match(failed, /role="alert"/u);
  assert.match(failed, />Open cached copy</u);
  const cached = renderToStaticMarkup(createElement(RemotePreviewStatus, { ...props, preview: { ...preview, cachedOnly: true, fetchedAt: 1234, url: "preview" } }));
  assert.match(cached, /Cached copy · downloaded/u);
  assert.match(cached, />Refresh from remote</u);
});

test("the launcher submenu row keeps its own listbox navigation model", () => {
  const options = [
    { value: "fable", label: "Fable" },
    { value: "opus", label: "Opus" },
  ];
  const submenu = {
    label: "Effort",
    value: "medium",
    options: [{ value: "medium", label: "Medium" }],
    onChange: () => undefined,
  };
  assert.equal(launcherSelectNavOptions(options, undefined), options);
  const nav = launcherSelectNavOptions(options, submenu);
  assert.equal(nav.length, 3);
  assert.deepEqual(nav[2], {
    value: LAUNCHER_SUBMENU_VALUE,
    label: "Effort",
    dividerBefore: true,
  });
  assert.equal(launcherSubmenuKeyAction("ArrowRight"), "open");
  assert.equal(launcherSubmenuKeyAction("Enter"), "open");
  assert.equal(launcherSubmenuKeyAction(" "), "open");
  assert.equal(launcherSubmenuKeyAction("ArrowLeft"), "close");
  assert.equal(launcherSubmenuKeyAction("ArrowDown"), null);
});

test("the launcher submenu row announces its nested list in both states", () => {
  const props = {
    id: "launcher-select-x-option-2",
    rowRef: { current: null },
    submenu: {
      label: "Effort",
      ariaLabel: "Reasoning effort",
      value: "medium",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
      ],
      onChange: () => undefined,
    },
    highlighted: true,
    onOpen: () => undefined,
    onClose: () => undefined,
    onHighlight: () => undefined,
    onReturnToParent: () => undefined,
  };
  const closed = renderToStaticMarkup(createElement(LauncherSelectSubmenuRow, {
    ...props,
    open: false,
  }));
  assert.match(closed, /class="launcher-select-separator" role="separator"/);
  assert.match(closed, /role="option"/);
  assert.match(closed, /aria-haspopup="listbox"/);
  assert.match(closed, /aria-expanded="false"/);
  assert.match(closed, /launcher-select-submenu-trigger/);
  assert.match(closed, /launcher-select-submenu-chevron/);
  assert.doesNotMatch(closed, /is-open/);
  assert.match(closed, />Medium</);

  const open = renderToStaticMarkup(createElement(LauncherSelectSubmenuRow, {
    ...props,
    open: true,
  }));
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /launcher-select-submenu-trigger is-open is-highlighted/);
  assert.match(open, /aria-controls="launcher-select-submenu-/);
});

test("the checkbox box recipe lives in primitives, not in the feature sheets", () => {
  const stylesDirectory = join(import.meta.dirname, "..", "src", "styles");
  const primitives = readFileSync(join(stylesDirectory, "primitives.css"), "utf8");
  const transcript = readFileSync(join(stylesDirectory, "features", "transcript.css"), "utf8");
  const shell = readFileSync(join(stylesDirectory, "features", "shell.css"), "utf8");

  // One rule carries appearance, border, fill and the checked glyph for every
  // checkbox in the app, including the GFM task-list inputs react-markdown
  // renders without a class.
  const recipe = primitives.match(/\.checkbox-control,[\s\S]*?\n\}/);
  assert.ok(recipe, "primitives.css must declare the shared checkbox recipe");
  assert.match(recipe[0], /\.settings-checkbox/);
  assert.match(recipe[0], /\.turn-markdown input\[type="checkbox"\]/);
  assert.match(recipe[0], /appearance: none/);
  assert.match(primitives, /background-image: var\(--checkbox-check\)/);
  assert.match(primitives, /\.checkbox-control:focus-visible/);
  assert.match(primitives, /\.checkbox-control:disabled/);

  // Feature sheets keep only their own modifiers.
  for (const [name, css] of [
    ["transcript.css", transcript],
    ["shell.css", shell],
  ] as const) {
    assert.doesNotMatch(css, /-webkit-appearance: none;\n\s+width: 1[34]px/, name);
    assert.doesNotMatch(css, /background-image: var\(--checkbox-check\)/, name);
  }
  const taskList = transcript.match(/\.turn-markdown input\[type="checkbox"\] \{([^}]*)\}/);
  assert.ok(taskList, "transcript.css must retune the task-list checkbox");
  assert.match(taskList[1], /--checkbox-size: 13px/);
  assert.match(taskList[1], /vertical-align: -2px/);
  assert.match(taskList[1], /cursor: default/);
});

test("the unified Precision Recessed menu system lives in tokens and primitives", () => {
  const stylesDirectory = join(import.meta.dirname, "..", "src", "styles");
  const tokens = readFileSync(join(stylesDirectory, "tokens.css"), "utf8");
  const primitives = readFileSync(join(stylesDirectory, "primitives.css"), "utf8");
  const selectCss = readFileSync(join(stylesDirectory, "components", "select.css"), "utf8");
  const shellCss = readFileSync(join(stylesDirectory, "features", "shell.css"), "utf8");
  const researchCss = readFileSync(join(stylesDirectory, "features", "research.css"), "utf8");
  const turnPaneCss = readFileSync(join(stylesDirectory, "features", "turn-pane.css"), "utf8");

  // Surface, item, divider, section label, and tactile keycap tokens are defined once.
  for (const token of [
    "--menu-surface-bg",
    "--menu-surface-border",
    "--menu-surface-shadow",
    "--menu-item-hover-bg",
    "--menu-item-selected-bg",
    "--menu-item-danger-hover-bg",
    "--menu-divider-bg",
    "--menu-keycap-border",
  ]) {
    assert.ok(tokens.includes(`${token}:`), `tokens.css must declare ${token}`);
  }

  // Primitives declare the single Option B surface, compact 26px row, inset dividers,
  // uppercase section labels, and tactile keycaps.
  assert.match(primitives, /\.popover-surface\s*\{[^}]*backdrop-filter:\s*blur\(18px\)/s);
  assert.match(primitives, /\.menu-item\s*\{[^}]*min-height:\s*26px[^}]*border-radius:\s*5px/s);
  assert.match(primitives, /\.menu-divider,\s*\.context-menu-divider,\s*\.composer-menu-divider,\s*\.launcher-select-separator,\s*\.research-folder-menu-separator/s);
  assert.match(primitives, /\.menu-section-label,\s*\.custom-select-group-label,\s*\.turn-pane-session-menu-label,\s*\.composer-menu-label,\s*\.settings-remote-add-menu-label/s);
  assert.match(primitives, /\.menu-shortcut,\s*\.context-menu-shortcut,\s*\.menu-item \.shortcut-hint/s);

  // Feature and component sheets do not re-declare drifted dividers or section labels.
  assert.doesNotMatch(selectCss, /\.launcher-select-separator\s*\{/);
  assert.doesNotMatch(selectCss, /\.custom-select-group-label\s*\{/);
  assert.doesNotMatch(shellCss, /\.context-menu-divider\s*\{/);
  assert.doesNotMatch(shellCss, /\.settings-remote-add-menu-label\s*\{/);
  assert.doesNotMatch(researchCss, /\.research-folder-menu-separator\s*\{/);
  assert.doesNotMatch(turnPaneCss, /\.turn-pane-session-menu-label\s*\{/);
});
