import assert from "node:assert/strict";
import test from "node:test";
import {
  expandedTerminalShortcutDisposition,
  terminalExpansionShortcutAllowed,
  appShortcutAllowsRepeat,
  appShortcutTargetsActivePane,
  contextualizeAppShortcut,
  parseAppShortcutCommand,
  resolveAppShortcut,
  showHideShortcutConflict,
  type AppShortcutInput,
} from "../src/lib/appShortcuts";

const shortcut = (overrides: Partial<AppShortcutInput>): AppShortcutInput => ({
  key: "",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
});

test("resolves qmux command and control shortcuts", () => {
  assert.deepEqual(resolveAppShortcut(shortcut({ key: "t", metaKey: true })), {
    type: "newPane",
  });
  assert.deepEqual(
    resolveAppShortcut(shortcut({ key: "n", metaKey: true, shiftKey: true })),
    { type: "newGroup" },
  );
  assert.deepEqual(resolveAppShortcut(shortcut({ key: "Tab", ctrlKey: true })), {
    type: "cyclePaneTab",
    direction: 1,
  });
  assert.deepEqual(
    resolveAppShortcut(shortcut({ key: "Tab", ctrlKey: true, shiftKey: true })),
    { type: "cyclePaneTab", direction: -1 },
  );
  assert.deepEqual(resolveAppShortcut(shortcut({ key: "4", metaKey: true })), {
    type: "focusTab",
    tabIndex: 3,
  });
  assert.deepEqual(
    resolveAppShortcut(shortcut({ key: "r", metaKey: true, shiftKey: true })),
    { type: "toggleSidebarMode" },
  );
  assert.equal(resolveAppShortcut(shortcut({ key: "`", metaKey: true })), null);
  assert.deepEqual(
    resolveAppShortcut(shortcut({ key: "ArrowUp", metaKey: true, altKey: true })),
    {
      type: "moveSidebarItem",
      direction: -1,
    },
  );
  assert.deepEqual(
    resolveAppShortcut(shortcut({ key: "ArrowDown", metaKey: true, altKey: true })),
    {
      type: "moveSidebarItem",
      direction: 1,
    },
  );
  assert.equal(resolveAppShortcut(shortcut({ key: "ArrowUp", altKey: true })), null);
  assert.equal(
    resolveAppShortcut(
      shortcut({ key: "ArrowUp", metaKey: true, altKey: true, editableTarget: true }),
    ),
    null,
  );

  assert.equal(resolveAppShortcut(shortcut({ key: ";", metaKey: true })), null);
  assert.equal(resolveAppShortcut(shortcut({ key: ";", ctrlKey: true })), null);
  assert.equal(
    resolveAppShortcut(shortcut({ key: "r", metaKey: true, altKey: true })),
    null,
  );
  // ⌘K opens the palette for web targets only; the terminal keeps it (clear
  // screen), matching the native classifier which never claims ⌘K.
  assert.deepEqual(resolveAppShortcut(shortcut({ key: "k", metaKey: true })), {
    type: "openCommandPalette",
  });
});

test("uses command-shift-t to leave Research and reopen tabs elsewhere", () => {
  const command = resolveAppShortcut(
    shortcut({ key: "t", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(command, { type: "restoreClosedPane" });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "focusTerminalMode",
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), {
    type: "restoreClosedPane",
  });
});

test("uses command-n for research home and a new shell in terminal mode", () => {
  const command = resolveAppShortcut(shortcut({ key: "n", metaKey: true }));
  assert.deepEqual(command, { type: "homeOrCycleAdapter" });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "focusResearchHome",
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), {
    type: "newPane",
  });
});

test("uses command-t for new research and new panes elsewhere", () => {
  const command = resolveAppShortcut(shortcut({ key: "t", metaKey: true }));
  assert.deepEqual(command, { type: "newPane" });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "openNewResearch",
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), {
    type: "newPane",
  });
});

test("uses command-d for a new document on Research and splits elsewhere", () => {
  const command = resolveAppShortcut(shortcut({ key: "d", metaKey: true }));
  assert.deepEqual(command, { type: "splitPaneBelow" });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "newDocument",
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), {
    type: "splitPaneBelow",
  });
});

test("uses command-shift-d to split left to right and leaves research alone", () => {
  const command = resolveAppShortcut(
    shortcut({ key: "d", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(command, { type: "splitPaneRight" });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "splitPaneRight",
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), {
    type: "splitPaneRight",
  });
});

test("binds follow-up navigation and the folder menu to research chords", () => {
  const followups = resolveAppShortcut(shortcut({ key: "j", metaKey: true }));
  assert.deepEqual(followups, { type: "focusFollowups" });
  const folderMenu = resolveAppShortcut(shortcut({ key: "o", metaKey: true }));
  assert.deepEqual(folderMenu, { type: "openFolderMenu" });
  // Mode-independent commands: App executes them only on the research
  // surface, so contextualization leaves them alone.
  for (const command of [followups!, folderMenu!]) {
    assert.deepEqual(contextualizeAppShortcut(command, "research"), command);
    assert.deepEqual(contextualizeAppShortcut(command, "terminal"), command);
  }
  // Modified variants stay unclaimed.
  assert.equal(
    resolveAppShortcut(shortcut({ key: "j", metaKey: true, shiftKey: true })),
    null,
  );
  assert.equal(
    resolveAppShortcut(shortcut({ key: "o", metaKey: true, altKey: true })),
    null,
  );
  assert.equal(resolveAppShortcut(shortcut({ key: "o", ctrlKey: true })), null);
});

test("opens conversation history from shift-command-h in either mode", () => {
  const history = resolveAppShortcut(
    shortcut({ key: "h", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(history, { type: "openConversationHistory" });
  assert.deepEqual(contextualizeAppShortcut(history!, "research"), history);
  assert.deepEqual(contextualizeAppShortcut(history!, "terminal"), history);
});

test("toggles the left and right panes from shift-command-g and shift-command-l", () => {
  const left = resolveAppShortcut(
    shortcut({ key: "g", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(left, { type: "toggleLeftSidebar" });
  assert.deepEqual(contextualizeAppShortcut(left!, "research"), left);
  assert.deepEqual(contextualizeAppShortcut(left!, "terminal"), left);

  const right = resolveAppShortcut(
    shortcut({ key: "l", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(right, { type: "toggleRightBar" });
  assert.deepEqual(contextualizeAppShortcut(right!, "research"), right);
  assert.deepEqual(contextualizeAppShortcut(right!, "terminal"), right);
});

test("keeps numbered tab shortcuts within the active mode", () => {
  const command = resolveAppShortcut(shortcut({ key: "4", metaKey: true }));
  assert.deepEqual(command, { type: "focusTab", tabIndex: 3 });
  assert.deepEqual(contextualizeAppShortcut(command!, "research"), {
    type: "focusResearchTab",
    tabIndex: 3,
  });
  assert.deepEqual(contextualizeAppShortcut(command!, "terminal"), command);
});

test("normalizes shifted bracket shortcuts", () => {
  const previous = resolveAppShortcut(
    shortcut({ key: "{", metaKey: true, shiftKey: true }),
  );
  const next = resolveAppShortcut(
    shortcut({ key: "}", metaKey: true, shiftKey: true }),
  );
  assert.deepEqual(previous, { type: "cycleAllTab", direction: -1 });
  assert.deepEqual(next, { type: "cycleAllTab", direction: 1 });
  assert.deepEqual(contextualizeAppShortcut(previous!, "research"), {
    type: "cyclePaneTab",
    direction: -1,
  });
  assert.deepEqual(contextualizeAppShortcut(next!, "research"), {
    type: "cyclePaneTab",
    direction: 1,
  });
  assert.deepEqual(contextualizeAppShortcut(previous!, "terminal"), previous);
  assert.deepEqual(contextualizeAppShortcut(next!, "terminal"), next);
});

test("leaves terminal command chords and control editing keys alone", () => {
  for (const key of ["a", "z", "Enter"]) {
    assert.equal(resolveAppShortcut(shortcut({ key, metaKey: true })), null);
  }
  assert.equal(
    resolveAppShortcut(shortcut({ key: "k", metaKey: true, terminalTarget: true })),
    null,
  );
  assert.equal(
    resolveAppShortcut(shortcut({ key: "w", ctrlKey: true, terminalTarget: true })),
    null,
  );
  assert.equal(resolveAppShortcut(shortcut({ key: "t", ctrlKey: true })), null);
});

test("command shortcuts do not capture their control counterparts", () => {
  const chords = [
    ...Array.from({ length: 9 }, (_, index) => ({
      key: String(index + 1),
      shiftKey: false,
      command: { type: "focusTab", tabIndex: index },
    })),
    { key: ",", shiftKey: false, command: { type: "openSettings" } },
    { key: "e", shiftKey: true, command: { type: "toggleTranscriptOrBrowser" } },
    { key: "w", shiftKey: false, command: { type: "closePane" } },
  ];
  for (const { key, shiftKey, command } of chords) {
    for (const target of [{}, { terminalTarget: true }, { editableTarget: true }]) {
      assert.deepEqual(
        resolveAppShortcut(shortcut({ key, shiftKey, metaKey: true, ...target })),
        command,
      );
      assert.equal(
        resolveAppShortcut(shortcut({ key, shiftKey, ctrlKey: true, ...target })),
        null,
        `Control counterpart must stay unclaimed: ${JSON.stringify({ key, shiftKey, ...target })}`,
      );
    }
  }
});

test("continuous adjustment commands repeat", () => {
  assert.equal(appShortcutAllowsRepeat({ type: "fontZoomIn" }), true);
  assert.equal(
    appShortcutAllowsRepeat({ type: "moveSidebarItem", direction: -1 }),
    true,
  );
  assert.equal(appShortcutAllowsRepeat({ type: "newPane" }), false);
});

test("parses semantic commands from native payloads", () => {
  assert.deepEqual(parseAppShortcutCommand("focusTab", 2), {
    type: "focusTab",
    tabIndex: 2,
  });
  assert.deepEqual(parseAppShortcutCommand("cycleAllTabPrevious", null), {
    type: "cycleAllTab",
    direction: -1,
  });
  assert.deepEqual(parseAppShortcutCommand("newGroup", null), {
    type: "newGroup",
  });
  assert.deepEqual(parseAppShortcutCommand("focusTerminalMode", null), {
    type: "focusTerminalMode",
  });
  assert.deepEqual(parseAppShortcutCommand("toggleSidebarMode", null), {
    type: "toggleSidebarMode",
  });
  assert.deepEqual(parseAppShortcutCommand("moveSidebarItemUp", null), {
    type: "moveSidebarItem",
    direction: -1,
  });
  assert.deepEqual(parseAppShortcutCommand("moveSidebarItemDown", null), {
    type: "moveSidebarItem",
    direction: 1,
  });
  // Emitted by the native stranded-WKWebView fallback for Cmd+K; Swift has
  // already consumed the keyDown by then, so dropping it kills the chord.
  assert.deepEqual(parseAppShortcutCommand("openCommandPalette", null), {
    type: "openCommandPalette",
  });
  assert.deepEqual(parseAppShortcutCommand("newDocument", null), {
    type: "newDocument",
  });
  assert.deepEqual(parseAppShortcutCommand("focusFollowups", null), {
    type: "focusFollowups",
  });
  assert.deepEqual(parseAppShortcutCommand("openFolderMenu", null), {
    type: "openFolderMenu",
  });
  assert.deepEqual(parseAppShortcutCommand("splitPaneRight", null), {
    type: "splitPaneRight",
  });
  assert.deepEqual(parseAppShortcutCommand("closeUnavailableRemotePane", null), {
    type: "closeUnavailableRemotePane",
  });
  assert.equal(parseAppShortcutCommand("launcherOrCycleAdapter", null), null);
  assert.equal(parseAppShortcutCommand("focusTab", -1), null);
  assert.equal(parseAppShortcutCommand("notACommand", null), null);
});

test("show/hide accelerator conflicts name the shadowed in-app shortcut", () => {
  // Display-form accelerators come from the backend's shortcut normalizer.
  assert.equal(
    showHideShortcutConflict("Shift+Command+R"),
    "toggle terminal/research mode",
  );
  assert.equal(showHideShortcutConflict("Command+T"), "open a new tab");
  assert.equal(showHideShortcutConflict("Command+4"), "focus tab 4");
  assert.equal(showHideShortcutConflict("Control+4"), null);
  assert.equal(showHideShortcutConflict("Control+,"), null);
  assert.equal(showHideShortcutConflict("Shift+Control+E"), null);
  assert.equal(showHideShortcutConflict("Control+W"), null);
  assert.equal(showHideShortcutConflict("Control+Tab"), "cycle tabs");
  assert.equal(
    showHideShortcutConflict("Option+Command+Up"),
    "move the active tab",
  );
  assert.equal(showHideShortcutConflict("Option+Up"), null);
  assert.equal(
    showHideShortcutConflict("Shift+Command+["),
    "cycle tabs",
  );
  // ⌘K only opens the palette for web targets, but a system-wide chord
  // shadows that too.
  assert.equal(showHideShortcutConflict("Command+K"), "open the command palette");
  assert.equal(showHideShortcutConflict("Command+J"), "jump to the follow-ups");
  assert.equal(
    showHideShortcutConflict("Command+O"),
    "open the research folder menu",
  );
  // Non-colliding and non-DOM chords stay quiet.
  assert.equal(showHideShortcutConflict("Option+Space"), null);
  assert.equal(showHideShortcutConflict("Shift+Command+A"), null);
  assert.equal(showHideShortcutConflict("Command+F13"), null);
  assert.equal(showHideShortcutConflict(null), null);
});

test("only pane-targeted commands are withheld from an unknown origin pane", () => {
  // These act on whatever pane is active, so a chord whose origin pane React
  // no longer knows must not run them against an unintended pane.
  assert.equal(appShortcutTargetsActivePane({ type: "closePane" }), true);
  assert.equal(appShortcutTargetsActivePane({ type: "closeUnavailableRemotePane" }), true);
  assert.equal(appShortcutTargetsActivePane({ type: "splitPaneBelow" }), true);
  assert.equal(appShortcutTargetsActivePane({ type: "splitPaneRight" }), true);
  assert.equal(
    appShortcutTargetsActivePane({ type: "toggleTranscriptOrBrowser" }),
    true,
  );
  // Reorders the active sidebar item, so a stale native chord must be dropped.
  assert.equal(
    appShortcutTargetsActivePane({ type: "moveSidebarItem", direction: 1 }),
    true,
  );
  // Everything else is pane-independent and must survive: the native monitor
  // already consumed the keystroke, so withholding these would lose it.
  assert.equal(appShortcutTargetsActivePane({ type: "toggleSidebarMode" }), false);
  assert.equal(appShortcutTargetsActivePane({ type: "newDocument" }), false);
  assert.equal(appShortcutTargetsActivePane({ type: "focusFollowups" }), false);
  assert.equal(appShortcutTargetsActivePane({ type: "openFolderMenu" }), false);
  assert.equal(
    appShortcutTargetsActivePane({ type: "openConversationHistory" }),
    false,
  );
  assert.equal(appShortcutTargetsActivePane({ type: "toggleLeftSidebar" }), false);
  assert.equal(appShortcutTargetsActivePane({ type: "toggleRightBar" }), false);
  assert.equal(appShortcutTargetsActivePane({ type: "openSettings" }), false);
  assert.equal(
    appShortcutTargetsActivePane({ type: "focusTab", tabIndex: 0 }),
    false,
  );
  assert.equal(
    appShortcutTargetsActivePane({ type: "cyclePaneTab", direction: 1 }),
    false,
  );
});

test("terminal expansion is a pane-scoped, nonrepeating native and web command", () => {
  const command = { type: "toggleTerminalExpanded" } as const;
  assert.deepEqual(resolveAppShortcut(shortcut({ key: "Enter", metaKey: true, shiftKey: true, terminalTarget: true })), command);
  assert.deepEqual(parseAppShortcutCommand(command.type, null), command);
  assert.equal(appShortcutTargetsActivePane(command), true);
  assert.equal(appShortcutAllowsRepeat(command), false);
  assert.equal(resolveAppShortcut(shortcut({ key: "Enter", metaKey: true })), null);
});


test("expanded terminal Close restores and layout-only commands cannot change hidden UI", () => {
  assert.equal(expandedTerminalShortcutDisposition({ type: "closePane" }, true), "restore");
  assert.equal(expandedTerminalShortcutDisposition({ type: "closePane" }, false), "run");
  assert.equal(expandedTerminalShortcutDisposition({ type: "toggleTerminalExpanded" }, true), "restore");
  for (const type of ["toggleLeftSidebar", "toggleRightBar"] as const) {
    assert.equal(expandedTerminalShortcutDisposition({ type }, true), "ignore");
    assert.equal(expandedTerminalShortcutDisposition({ type }, false), "run");
  }
  assert.equal(expandedTerminalShortcutDisposition({ type: "moveSidebarItem", direction: 1 }, true), "ignore");
  for (const type of ["splitPaneBelow", "splitPaneRight"] as const) {
    assert.equal(expandedTerminalShortcutDisposition({ type }, true), "restore-and-run");
  }
  for (const type of ["openSettings", "fontZoomIn", "newPane", "openConversationHistory"] as const) {
    assert.equal(expandedTerminalShortcutDisposition({ type }, true), "run");
  }
  assert.equal(expandedTerminalShortcutDisposition({ type: "cyclePaneTab", direction: 1 }, true), "run");
});

test("expansion opens only from terminal context but restores from search and web controls", () => {
  assert.equal(terminalExpansionShortcutAllowed(false, true, false), true);
  assert.equal(terminalExpansionShortcutAllowed(false, false, true), false);
  assert.equal(terminalExpansionShortcutAllowed(false, true, true), false);
  assert.equal(terminalExpansionShortcutAllowed(false, false, false), false);
  assert.equal(terminalExpansionShortcutAllowed(true, true, true), true);
  assert.equal(terminalExpansionShortcutAllowed(true, false, false), true);
});

test("Cmd-Shift-B toggles the browser from web and terminal targets", () => {
  for (const terminalTarget of [false, true]) {
    assert.deepEqual(resolveAppShortcut(shortcut({
      key: "B", metaKey: true, shiftKey: true, terminalTarget,
    })), { type: "toggleBrowser" });
  }
  assert.equal(resolveAppShortcut(shortcut({ key: "b", metaKey: true })), null);
  assert.equal(resolveAppShortcut(shortcut({ key: "b", ctrlKey: true, shiftKey: true })), null);
  assert.deepEqual(parseAppShortcutCommand("toggleBrowser", null), { type: "toggleBrowser" });
  assert.equal(appShortcutTargetsActivePane({ type: "toggleBrowser" }), true);
  assert.equal(appShortcutAllowsRepeat({ type: "toggleBrowser" }), false);
});
