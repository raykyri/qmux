// @ts-check
//
// Progressive enhancement for the landing page's qmux replica.
//
// The server renders the replica's finished state as inert markup (see
// web/landing/AppMockup.tsx). This script turns parts of it on:
//
//   replay  — rewinds the session and streams it back: the terminal writes its
//             command output block by block while the transcript fills in behind
//             it, driven by the shared `data-step` timeline in the markup.
//   queue   — makes the composer real. Typing and queueing stacks turn cards
//             above it and updates the sidebar tab's queue pill, which is the
//             product's headline interaction rather than a decorative one.
//   groups  — expands and collapses the sidebar's project groups.
//   panes   — collapses and restores the sidebar and the transcript, and expands
//             the transcript over the window, with the app's own restore
//             affordances.
//   panels  — the five surfaces the right pane's header opens: the prompt
//             library, the notification journal, the split queue, the browser
//             overlay, and the artifact tray. They interlock: a saved prompt
//             lands in the composer, opening an artifact hands it to the
//             browser, and the journal marks, mutes, and confirms-to-clear
//             notifications.
//   images  — opens transcript thumbnails at their original resolution in the
//             same modal lightbox as the desktop app.
//   disclosures — expands injected task notifications, environment updates,
//             and skill instructions without crowding the conversation.
//   menus   — opens the transcript-message and composer overflow menus. Their
//             items are intentionally inert: this is a product tour, not a
//             clipboard, publishing, or session-management surface.
//   sidebar-menus — the sidebar's right-click menus: a tab's details menu and
//             the group menu behind the … button. Only the collapse item does
//             work; the rest dismiss, like every other menu here.
//   research — the sidebar's Terminal/Agents toggle and the half of the window
//             behind it: switching modes swaps the sidebar's list and the stage,
//             selecting a research row opens that document, and a folder expands
//             and collapses in place.
//   journal — the Recent Activity feed (the view id is still "journal"). Its
//             composer adds entries for real, an entry's menu deletes one, and
//             the undo bar puts it back. Nothing is hydrated here, so a pasted
//             URL lands as a link card; the embedded tweets are the ones the
//             fixture shipped.
//   research-menus — the research sidebar's right-click menus, one per row,
//             carrying the app's A and D keycaps. Their items dismiss, like
//             every other menu here.
//
// Each is independent: `data-mock-features` on the replica selects which ones
// run, and any that is dropped leaves the rendered finished state in place.
//
// Two rules hold everywhere here:
//   * Nothing is required. If this file never loads, the page is the static
//     replica it already was.
//   * The replica is a labelled image only while it is inert. As soon as a
//     control becomes real, the image role has to go and the decorative parts
//     have to be hidden from assistive tech instead — a focusable control inside
//     a presentational subtree is worse than no control at all.

/**
 * Give one replica its own state, timers, and element-scoped handlers.
 * Document-level dismissal listeners remain harmlessly independent because
 * their open-menu state lives inside this closure.
 * @param {HTMLElement} mockup
 * @param {boolean} replayBoot
 */
function enhanceQmuxMockup(mockup, replayBoot) {
  const frame = mockup.closest(".app-mockup-frame");
  const features = new Set((mockup.dataset.mockFeatures || "").split(/\s+/).filter(Boolean));

  if (features.size === 0) {
    return;
  }

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const status = frame ? frame.querySelector(".mock-demo-status") : null;

  /** @param {string} message */
  function announce(message) {
    if (status) {
      status.textContent = message;
    }
  }

  /**
   * Subtrees that stay decorative. They hold no focusable elements, so hiding
   * them from assistive tech is safe, and it keeps a screen reader from wading
   * through a terminal dump to reach the controls that do work.
   * @param {string[]} selectors
   */
  function hideFromAssistiveTech(selectors) {
    for (const selector of selectors) {
      for (const node of mockup.querySelectorAll(selector)) {
        node.setAttribute("aria-hidden", "true");
      }
    }
  }

  // ---------------------------------------------------------------- replay

  const CANCELLED = Symbol("cancelled");

  function createReplay() {
    let token = 0;
    let playing = false;
    let played = false;
    /** @type {HTMLElement | null} */
    let preparedScreen = null;

    function activeContext() {
      const screen = mockup.querySelector('.mock-terminal-screen:not([hidden])');
      const timeline = mockup.querySelector('.turn-timeline:not([hidden])');
      if (!(screen instanceof HTMLElement) || !(timeline instanceof HTMLElement)) {
        return null;
      }
      const stepped = /** @type {HTMLElement[]} */ ([
        ...screen.querySelectorAll("[data-step]"),
        ...timeline.querySelectorAll("[data-step]"),
      ]);
      const cursor = screen.querySelector(".mock-terminal-cursor");
      const tail = screen.querySelector(".mock-terminal-tail");
      const dot = mockup.querySelector(".pane-tab-row.is-selected .pane-tab-dot");
      const selectedRow = mockup.querySelector(".pane-tab-row.is-selected");
      return {
        cursor,
        dot,
        dotClass: dot ? dot.className : "",
        isWorking:
          selectedRow instanceof HTMLElement && selectedRow.dataset.mockSessionStatus === "active",
        screen,
        stepped,
        tail,
        timeline,
      };
    }

    if (!activeContext()) {
      return null;
    }

    /**
     * A cancellable pause. Every await in a run checks the token it started
     * with, so a second play() (or a skip) abandons the first run's tail.
     * @param {number} ms
     * @param {number} runToken
     */
    const sleep = (ms, runToken) =>
      new Promise((resolve, reject) => {
        window.setTimeout(() => (runToken === token ? resolve(undefined) : reject(CANCELLED)), ms);
      });

    /** @param {Element} node */
    function reveal(node) {
      node.classList.remove("is-pending");
      node.classList.add("is-revealed");
    }

    /** @param {HTMLElement} timeline */
    function scrollTranscriptToTail(timeline) {
      // Follow new output while replaying; the timeline remains a user-scrollable
      // surface before, during, and after the replay.
      timeline.scrollTop = timeline.scrollHeight;
    }

    /**
     * @param {NonNullable<ReturnType<typeof activeContext>>} context
     * @param {number} visibleThroughStep
     * @param {boolean} [animateVisible]
     */
    function rewind(context, visibleThroughStep, animateVisible = true) {
      for (const node of context.stepped) {
        const visible = Number(node.dataset.step) <= visibleThroughStep;
        node.classList.toggle("is-pending", !visible);
        node.classList.toggle("is-revealed", visible && animateVisible);
        if (node.classList.contains("mock-terminal-block")) {
          for (const line of node.querySelectorAll(".mock-terminal-line")) {
            line.classList.toggle("is-pending", !visible);
            line.classList.toggle("is-revealed", visible && animateVisible);
          }
        }
      }
      if (context.cursor) {
        const visibleLines = context.screen.querySelectorAll(
          ".mock-terminal-block.is-revealed .mock-terminal-line",
        );
        const lastVisibleLine = visibleLines.item(visibleLines.length - 1);
        if (lastVisibleLine) {
          lastVisibleLine.appendChild(context.cursor);
        } else if (context.tail) {
          context.tail.appendChild(context.cursor);
        }
      }
      context.timeline.scrollTop = 0;
    }

    /** @param {NonNullable<ReturnType<typeof activeContext>>} context */
    function showFinalState(context) {
      preparedScreen = null;
      for (const node of context.stepped) {
        node.classList.remove("is-pending", "is-revealed");
        for (const line of node.querySelectorAll(".mock-terminal-line")) {
          line.classList.remove("is-pending", "is-revealed");
        }
      }
      if (context.tail && context.cursor) {
        context.tail.appendChild(context.cursor);
      }
      if (context.dot) {
        context.dot.className = context.dotClass;
      }
      scrollTranscriptToTail(context.timeline);
    }

    /** @param {NonNullable<ReturnType<typeof activeContext>>} context */
    function replayStartStep(context) {
      const terminalSteps = [...context.screen.querySelectorAll(".mock-terminal-block[data-step]")]
        .map((node) => Number(node.getAttribute("data-step")))
        .filter(Number.isFinite);
      return terminalSteps.length > 0 ? Math.min(...terminalSteps) : 0;
    }

    // Transfer the server-rendered, pre-paint staging hints to the replay's
    // runtime classes without animating or changing what is currently visible.
    function prepare() {
      const context = activeContext();
      if (!context || !context.isWorking || context.stepped.length === 0) {
        return;
      }
      rewind(context, replayStartStep(context), false);
      preparedScreen = context.screen;
    }

    async function play() {
      const context = activeContext();
      if (!context || context.stepped.length === 0) {
        return;
      }
      if (!context.isWorking) {
        showFinalState(context);
        return;
      }
      const visibleThroughStep = replayStartStep(context);
      const steps = [
        ...new Set(context.stepped.map((node) => Number(node.dataset.step))),
      ]
        .filter((step) => step > visibleThroughStep)
        .sort((a, b) => a - b);
      token += 1;
      const runToken = token;
      playing = true;
      played = true;
      mockup.classList.add("is-playing");
      if (context.dot) {
        context.dot.className = "pane-tab-dot status-active";
      }
      // A working session opens with its first completed command and matching
      // transcript already visible. Only newer activity streams in.
      if (preparedScreen === context.screen) {
        preparedScreen = null;
      } else {
        rewind(context, visibleThroughStep);
      }
      onStateChange();
      try {
        await sleep(260, runToken);
        for (const step of steps) {
          const nodes = context.stepped.filter((node) => Number(node.dataset.step) === step);
          for (const node of nodes) {
            if (!node.classList.contains("mock-terminal-block")) {
              reveal(node);
              scrollTranscriptToTail(context.timeline);
              await sleep(140, runToken);
              continue;
            }
            // A command's output lands in a burst, the way a real pane fills.
            reveal(node);
            for (const line of node.querySelectorAll(".mock-terminal-line")) {
              reveal(line);
              if (context.cursor) {
                line.appendChild(context.cursor);
              }
              await sleep(34, runToken);
            }
          }
          await sleep(520, runToken);
        }
        if (context.tail && context.cursor) {
          context.tail.appendChild(context.cursor);
        }
        playing = false;
        mockup.classList.remove("is-playing");
        if (context.dot) {
          context.dot.className = context.dotClass;
        }
        onStateChange();
        announce("Session replay finished.");
      } catch (error) {
        if (error !== CANCELLED) {
          throw error;
        }
      }
    }

    function skip() {
      token += 1;
      playing = false;
      mockup.classList.remove("is-playing");
      const context = activeContext();
      if (context) {
        showFinalState(context);
      }
      onStateChange();
    }

    /** @type {() => void} */
    let onStateChange = () => {};

    return {
      prepare,
      play,
      skip,
      isPlaying: () => playing,
      hasPlayed: () => played,
      isWorking: () => Boolean(activeContext()?.isWorking),
      /** @param {() => void} listener */
      onChange(listener) {
        onStateChange = listener;
      },
    };
  }

  // ----------------------------------------------------------------- queue

  const X_ICON =
    '<svg class="lucide" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
    'aria-hidden="true" focusable="false"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  /**
   * Swaps a decorative <span> control for the real element, carrying its
   * attributes and contents over so the app's skin and the markup's own hooks
   * still apply.
   * @param {Element | null} node
   * @param {string} tagName
   */
  function promote(node, tagName) {
    if (!(node instanceof HTMLElement)) {
      return null;
    }
    const replacement = document.createElement(tagName);
    // Every attribute, not just the class: the markup's own hooks (data-mock-action)
    // have to survive the swap.
    for (const attribute of node.attributes) {
      replacement.setAttribute(attribute.name, attribute.value);
    }
    // A promoted control is by definition meant to be reachable, so it never
    // inherits the decorative subtree's aria-hidden (the sidebar header ships
    // hidden wholesale and its buttons become real one feature at a time).
    replacement.removeAttribute("aria-hidden");
    replacement.innerHTML = node.innerHTML;
    if (replacement instanceof HTMLButtonElement) {
      replacement.type = "button";
    }
    node.replaceWith(replacement);
    return replacement;
  }

  /**
   * Positions a portaled context menu at coordinates already relative to the
   * replica, then clamps it inside — the app's clampContextMenuToViewport,
   * against the window rather than the page.
   * @param {HTMLElement} menu
   * @param {number} x
   * @param {number} y
   */
  function placeContextMenu(menu, x, y) {
    menu.hidden = false;
    menu.style.left = `${Math.max(8, Math.min(x, mockup.clientWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, mockup.clientHeight - menu.offsetHeight - 8))}px`;
  }

  /**
   * Pointer coordinates relative to the replica, which is what every menu here
   * is positioned against.
   * @param {MouseEvent} event
   */
  function pointerInMockup(event) {
    const rect = mockup.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  /**
   * The open menu's item whose single-letter keycap matches a pressed key, if
   * any. Menus that display keycaps honor them while open; what the item then
   * does is the caller's decision, same as a click on it.
   * @param {HTMLElement} menu
   * @param {string} key
   */
  function keycapItem(menu, key) {
    if (key.length !== 1) {
      return null;
    }
    for (const item of menu.querySelectorAll("[data-mock-context-item]")) {
      const cap = item.querySelector("kbd");
      if (cap && cap.textContent && cap.textContent.trim().toLowerCase() === key.toLowerCase()) {
        return item instanceof HTMLElement ? item : null;
      }
    }
    return null;
  }

  function createQueue() {
    const composer = mockup.querySelector(".native-input");
    const field = mockup.querySelector(".mock-textarea");
    const actions = mockup.querySelector(".native-input-submit-actions");
    if (
      !composer ||
      !(field instanceof HTMLElement) ||
      !actions ||
      !mockup.querySelector(".turn-timeline:not([hidden])") ||
      !mockup.querySelector(".pane-tab-row.is-selected .pane-tab")
    ) {
      return null;
    }

    const currentTimeline = () => mockup.querySelector(".turn-timeline:not([hidden])");
    const currentPaneTab = () => mockup.querySelector(".pane-tab-row.is-selected .pane-tab");

    const textarea = document.createElement("textarea");
    textarea.className = field.className;
    textarea.rows = 1;
    textarea.placeholder = field.textContent || "";
    textarea.setAttribute("aria-label", "Message for the agent (demo)");
    field.replaceWith(textarea);

    const stack = document.createElement("div");
    stack.className = "queued-turn-stack";
    composer.prepend(stack);

    // Only the two submit buttons do anything here; the queue dropdown stays
    // decorative, while the overflow menu is enhanced independently below.
    const buttons = [...actions.querySelectorAll(".control-button")];
    const sendNowButton = promote(buttons[0] ?? null, "button");
    const queueButton = promote(buttons[1] ?? null, "button");
    for (const decorative of actions.querySelectorAll(".queue-menu-button")) {
      decorative.setAttribute("aria-hidden", "true");
    }

    function autoGrow() {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 120)}px`;
    }

    function queuedCount() {
      return stack.childElementCount;
    }

    function syncPaneTab() {
      const paneTab = currentPaneTab();
      if (!paneTab) {
        return;
      }
      const count = queuedCount();
      let meta = paneTab.querySelector(".pane-tab-meta");
      if (count === 0) {
        if (meta) {
          meta.remove();
        }
        return;
      }
      if (!meta) {
        meta = document.createElement("span");
        meta.className = "pane-tab-meta";
        paneTab.append(meta);
      }
      meta.innerHTML = "";
      const pill = document.createElement("small");
      pill.className = "pane-tab-status pane-tab-status-queued";
      pill.textContent = `${count} queued`;
      meta.append(pill);
    }

    /** @param {string} text */
    function addQueuedTurn(text) {
      const card = document.createElement("div");
      card.className = "queued-turn is-revealed";
      const body = document.createElement("div");
      body.className = "queued-turn-text";
      body.textContent = text;
      const cardActions = document.createElement("div");
      cardActions.className = "queued-turn-actions";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "control-button queued-turn-remove";
      remove.setAttribute("aria-label", `Remove queued turn: ${text}`);
      remove.innerHTML = X_ICON;
      remove.addEventListener("click", () => {
        card.remove();
        syncPaneTab();
        announce(
          queuedCount() === 0
            ? "Queue empty."
            : `Removed. ${queuedCount()} turn${queuedCount() === 1 ? "" : "s"} queued.`,
        );
      });
      cardActions.append(remove);
      card.append(body, cardActions);
      stack.append(card);
      stack.scrollTop = stack.scrollHeight;
      syncPaneTab();
      announce(`Queued. ${queuedCount()} turn${queuedCount() === 1 ? "" : "s"} waiting.`);
    }

    /** @param {string} text */
    function sendNow(text) {
      const timeline = currentTimeline();
      if (!timeline) {
        return;
      }
      const template = timeline.querySelector(".turn-card.role-user");
      if (!(template instanceof HTMLElement)) {
        return;
      }
      const card = /** @type {HTMLElement} */ (template.cloneNode(true));
      card.removeAttribute("data-step");
      card.classList.remove("is-pending");
      card.classList.add("is-revealed");
      const blocks = card.querySelector(".turn-blocks");
      if (blocks) {
        blocks.innerHTML = "";
        const block = document.createElement("div");
        block.className = "turn-message-block";
        const paragraph = document.createElement("p");
        paragraph.className = "turn-text";
        paragraph.textContent = text;
        block.append(paragraph);
        blocks.append(block);
      }
      const thinking = timeline.querySelector(".turn-thinking");
      timeline.insertBefore(card, thinking);
      if (thinking) {
        // The agent picks the steer up immediately, so the working indicator
        // stays pinned below it.
        thinking.classList.remove("is-pending");
      }
      timeline.scrollTop = timeline.scrollHeight;
      announce("Sent to the agent, interrupting its current work.");
    }

    function submit(/** @type {"queue" | "send"} */ mode) {
      const text = textarea.value.trim();
      if (!text) {
        textarea.focus();
        return;
      }
      if (mode === "queue") {
        addQueuedTurn(text);
      } else {
        sendNow(text);
      }
      textarea.value = "";
      autoGrow();
      textarea.focus();
    }

    textarea.addEventListener("input", autoGrow);
    textarea.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) {
        return;
      }
      event.preventDefault();
      submit("queue");
    });
    if (queueButton) {
      queueButton.addEventListener("click", () => submit("queue"));
    }
    if (sendNowButton) {
      sendNowButton.addEventListener("click", () => submit("send"));
    }

    mockup.addEventListener("mock-session-change", () => {
      stack.innerHTML = "";
      for (const status of mockup.querySelectorAll(".pane-tab-status-queued")) {
        status.closest(".pane-tab-meta")?.remove();
      }
    });

    autoGrow();
    return { reset: () => {
      stack.innerHTML = "";
      syncPaneTab();
    } };
  }

  // ----------------------------------------------------------------- panes

  const PANE_LABELS = {
    "hide-sidebar": {
      aria: "Collapse left sidebar",
      title: "Collapse left sidebar (⇧⌘G)",
    },
    "show-sidebar": {
      aria: "Show left sidebar",
      title: "Show left sidebar (⇧⌘G)",
    },
    "hide-right": {
      aria: "Collapse right sidebar",
      title: "Collapse right sidebar (⇧⌘L)",
    },
    "show-right": {
      aria: "Show right sidebar",
      title: "Show right sidebar (⇧⌘L)",
    },
    "expand-terminal": {
      aria: "Expand terminal",
      title: "Expand terminal (⌘⇧Enter)",
    },
    "restore-terminal": {
      aria: "Restore terminal",
      title: "Restore terminal (⌘⇧Enter)",
    },
    "expand-transcript": {
      aria: "Expand transcript",
      title: "Expand transcript (⌘⇧E / Ctrl+Shift+E)",
    },
    "restore-transcript": {
      aria: "Restore transcript",
      title: "Restore transcript (⌘⇧E / Ctrl+Shift+E)",
    },
  };

  /**
   * @param {Element} button
   * @param {keyof typeof PANE_LABELS} key
   */
  function applyPaneLabel(button, key) {
    const label = PANE_LABELS[key];
    button.setAttribute("aria-label", label.aria);
    button.setAttribute("title", label.title);
  }

  function createPanes() {
    const foundShell = mockup.querySelector(".app-shell");
    const foundSidebar = mockup.querySelector(".sidebar");
    const foundTurnPane = mockup.querySelector(".turn-pane");
    if (!foundShell || !foundSidebar || !foundTurnPane) {
      return null;
    }
    const shell = /** @type {Element} */ (foundShell);
    const sidebar = /** @type {Element} */ (foundSidebar);
    const turnPane = /** @type {Element} */ (foundTurnPane);
    const initiallyCollapsed = shell.classList.contains("is-sidebar-collapsed");
    const initiallyExpanded = shell.classList.contains("is-transcript-expanded");

    // Initial layout classes can ship from the server for replicas that open
    // on a different product state. Match their accessibility state before
    // promoting any controls inside those panes.
    sidebar.toggleAttribute("inert", initiallyCollapsed);
    turnPane.toggleAttribute("inert", shell.classList.contains("is-right-collapsed"));

    /**
     * Moves focus off a pane that is about to be hidden. Without this the
     * keyboard is left on a control inside a zero-width, clipped pane.
     * @param {string} action
     */
    function focusRestoreControl(action) {
      for (const candidate of mockup.querySelectorAll(`[data-mock-action="${action}"]`)) {
        if (candidate instanceof HTMLElement && candidate.offsetParent !== null) {
          candidate.focus();
          return;
        }
      }
    }

    /** @param {boolean} open */
    function setSidebar(open) {
      shell.classList.toggle("is-sidebar-collapsed", !open);
      // A collapsed pane is clipped, not removed, so `inert` is what actually
      // takes its controls out of the tab order and off the screen reader.
      sidebar.toggleAttribute("inert", !open);
      for (const button of mockup.querySelectorAll('[data-mock-action="toggle-sidebar"]')) {
        button.classList.toggle("is-active", !open);
        button.setAttribute("aria-pressed", String(!open));
        applyPaneLabel(button, open ? "hide-sidebar" : "show-sidebar");
      }
      if (open) {
        focusRestoreControl("hide-sidebar");
      } else {
        focusRestoreControl("show-sidebar");
      }
      announce(open ? "Sidebar shown." : "Sidebar hidden.");
    }

    /** @param {boolean} expanded */
    function setExpanded(expanded) {
      if (expanded) {
        shell.classList.remove("is-right-collapsed");
        setTerminalExpanded(false);
        turnPane.removeAttribute("inert");
      }
      shell.classList.toggle("is-transcript-expanded", expanded);
      for (const button of mockup.querySelectorAll('[data-mock-action="expand-transcript"]')) {
        button.classList.toggle("is-active", expanded);
        button.setAttribute("aria-pressed", String(expanded));
        applyPaneLabel(button, expanded ? "restore-transcript" : "expand-transcript");
      }
      announce(expanded ? "Transcript expanded." : "Transcript restored.");
    }

    /** @param {boolean} expanded */
    function setTerminalExpanded(expanded) {
      shell.classList.toggle("is-terminal-expanded", expanded);
      if (expanded) setExpanded(false);
      turnPane.toggleAttribute("inert", expanded || shell.classList.contains("is-right-collapsed"));
      for (const button of mockup.querySelectorAll('[data-mock-action="expand-terminal"]')) {
        button.setAttribute("aria-pressed", String(expanded));
        applyPaneLabel(button, expanded ? "restore-terminal" : "expand-terminal");
      }
    }

    /** @param {boolean} open */
    function setRightPane(open) {
      if (open) setTerminalExpanded(false);
      if (!open) {
        // Hiding a pane that is currently covering the window would leave the
        // expanded state set with nothing to show it on.
        setExpanded(false);
      }
      shell.classList.toggle("is-right-collapsed", !open);
      turnPane.toggleAttribute("inert", !open);
      if (open) {
        focusRestoreControl("hide-right");
      } else {
        focusRestoreControl("show-right");
      }
      announce(open ? "Transcript shown." : "Transcript hidden.");
    }

    /** @type {Record<string, () => void>} */
    const handlers = {
      "toggle-sidebar": () => setSidebar(shell.classList.contains("is-sidebar-collapsed")),
      "hide-sidebar": () => setSidebar(false),
      "show-sidebar": () => setSidebar(true),
      "expand-terminal": () => setTerminalExpanded(!shell.classList.contains("is-terminal-expanded")),
      "hide-right": () => setRightPane(false),
      "show-right": () => setRightPane(true),
      "expand-transcript": () =>
        setExpanded(!shell.classList.contains("is-transcript-expanded")),
    };

    for (const node of [...mockup.querySelectorAll("[data-mock-action]")]) {
      const action = node instanceof HTMLElement ? node.dataset.mockAction ?? "" : "";
      const handler = handlers[action];
      if (!handler) {
        continue;
      }
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      const labelKey =
        action === "toggle-sidebar"
          ? initiallyCollapsed
            ? "show-sidebar"
            : "hide-sidebar"
          : action === "expand-transcript" && initiallyExpanded
            ? "restore-transcript"
            : action;
      applyPaneLabel(button, /** @type {keyof typeof PANE_LABELS} */ (labelKey));
      if (action === "toggle-sidebar") {
        button.classList.toggle("is-active", initiallyCollapsed);
        button.setAttribute("aria-pressed", String(initiallyCollapsed));
      }
      if (action === "expand-transcript") {
        // A toggle reports its state from the start, not only once pressed.
        button.classList.toggle("is-active", initiallyExpanded);
        button.setAttribute("aria-pressed", String(initiallyExpanded));
      }
      button.addEventListener("click", handler);
    }
    return {};
  }

  // ---------------------------------------------------------------- panels

  const PANEL_LABELS = {
    "prompt-library": ["Prompt library", "Prompt library"],
    journal: ["Journal", "Journal"],
    "queue-split": ["Split transcript and queue", "Use floating queue"],
    browser: ["Show browser", "Hide browser"],
    artifacts: ["Show artifact tray", "Hide artifact tray"],
  };
  const POPOVER_PANELS = ["prompt-library", "journal", "artifacts"];

  function createPanels() {
    const composerField = () => mockup.querySelector(".mock-textarea");
    /** @type {Map<string, HTMLElement>} */
    const panels = new Map();
    for (const panel of mockup.querySelectorAll("[data-mock-panel]")) {
      if (panel instanceof HTMLElement && panel.dataset.mockPanel) {
        panels.set(panel.dataset.mockPanel, panel);
      }
    }
    const splitTarget = mockup.querySelector(".turn-sidebar-input");
    if (panels.size === 0 && !splitTarget) {
      return null;
    }

    /** @type {Map<string, HTMLElement[]>} */
    const triggers = new Map();
    /** @type {Map<string, { address: string; kind: "default" | "visualization" }>} */
    const browsersBySession = new Map();
    const initialBrowserAddress = mockup.querySelector("[data-mock-browser-url]");
    const defaultBrowserAddress = initialBrowserAddress ? browserAddressText(initialBrowserAddress) : "";
    function selectedBrowserSession() {
      const row = mockup.querySelector(".pane-tab-row.is-selected");
      return row instanceof HTMLElement ? row.dataset.mockSessionTab ?? "" : "";
    }
    function syncBrowserBadges() {
      for (const row of mockup.querySelectorAll("[data-mock-session-tab]")) {
        if (!(row instanceof HTMLElement)) continue;
        const badge = row.querySelector("[data-mock-browser-badge]");
        const restored = row.querySelector("[data-mock-restored-badge]");
        if (badge instanceof HTMLElement) {
          badge.hidden = !browsersBySession.has(row.dataset.mockSessionTab ?? "") ||
            (restored instanceof HTMLElement && !restored.hidden);
        }
      }
    }
    /** @param {string} name */
    const isOpen = (name) => {
      const panel = panels.get(name);
      return name === "queue-split"
        ? Boolean(splitTarget && splitTarget.classList.contains("is-split"))
        : Boolean(panel && !panel.hidden);
    };

    /**
     * @param {string} name
     * @param {boolean} open
     * @param {boolean} rememberBrowser
     */
    function setPanel(name, open, rememberBrowser = true) {
      if (open && name !== "browser") {
        mockup.querySelector(".app-shell")?.classList.remove("is-right-collapsed");
        mockup.querySelector(".turn-pane")?.removeAttribute("inert");
      }
      if (name === "browser") {
        const sessionId = selectedBrowserSession();
        if (rememberBrowser && sessionId) {
          if (open) {
            const address = mockup.querySelector("[data-mock-browser-url]");
            const page = mockup.querySelector(".browser-overlay-page");
            browsersBySession.set(sessionId, {
              address: address ? browserAddressText(address) : "",
              kind: page instanceof HTMLElement && page.dataset.mockBrowserKind === "visualization"
                ? "visualization" : "default",
            });
          } else {
            browsersBySession.delete(sessionId);
          }
        }
        syncBrowserBadges();
      }
      if (name === "queue-split") {
        if (splitTarget) {
          splitTarget.classList.toggle("is-split", open);
          syncQueueEmptyState();
        }
      } else {
        const panel = panels.get(name);
        if (panel) {
          panel.hidden = !open;
          panel.toggleAttribute("inert", !open);
        }
      }
      const labels = PANEL_LABELS[/** @type {keyof typeof PANEL_LABELS} */ (name)];
      for (const trigger of triggers.get(name) ?? []) {
        trigger.classList.toggle("is-active", open);
        trigger.setAttribute("aria-pressed", String(open));
        if (labels) {
          trigger.setAttribute("aria-label", open ? labels[1] : labels[0]);
          trigger.setAttribute("title", open ? labels[1] : labels[0]);
        }
      }
    }

    /** @param {"default" | "visualization"} kind */
    function showBrowserPage(kind) {
      const page = mockup.querySelector(".browser-overlay-page");
      if (page instanceof HTMLElement) {
        page.dataset.mockBrowserKind = kind;
      }
      for (const preview of mockup.querySelectorAll("[data-mock-browser-page]")) {
        if (preview instanceof HTMLElement) {
          preview.hidden = preview.dataset.mockBrowserPage !== kind;
        }
      }
    }

    // An inactive tab keeps its browser and badge. Switching back restores
    // that tab's page, while a tab without a browser leaves the overlay closed.
    mockup.addEventListener("mock-session-change", () => {
      const row = mockup.querySelector(".pane-tab-row.is-selected");
      const restored = row?.querySelector("[data-mock-restored-badge]");
      if (restored instanceof HTMLElement) restored.hidden = true;
      const browser = browsersBySession.get(selectedBrowserSession());
      const address = mockup.querySelector("[data-mock-browser-url]");
      if (browser) {
        if (address) setBrowserAddress(address, browser.address);
        showBrowserPage(browser.kind);
      } else {
        if (address) setBrowserAddress(address, defaultBrowserAddress);
        showBrowserPage("default");
      }
      setPanel("browser", Boolean(browser), false);
    });

    // Only one popover at a time, the way the app's menus behave.
    /** @param {string} name */
    function togglePanel(name) {
      const open = !isOpen(name);
      if (open) {
        for (const other of POPOVER_PANELS) {
          if (other !== name) {
            setPanel(other, false);
          }
        }
      }
      setPanel(name, open);
    }

    // A split queue with nothing in it needs to say so rather than show a gap.
    function syncQueueEmptyState() {
      const stack = mockup.querySelector(".queued-turn-stack");
      if (!splitTarget) {
        return;
      }
      let empty = splitTarget.querySelector(".queue-empty-state");
      const needed =
        splitTarget.classList.contains("is-split") && (!stack || stack.childElementCount === 0);
      if (needed && !empty) {
        empty = document.createElement("div");
        empty.className = "empty-state turn-empty-state queue-empty-state";
        const label = document.createElement("span");
        label.textContent = "No turns queued";
        empty.append(label);
        (stack ?? splitTarget).before(empty);
      } else if (!needed && empty) {
        empty.remove();
      }
    }

    for (const node of [...mockup.querySelectorAll("[data-mock-action]")]) {
      const action = node instanceof HTMLElement ? node.dataset.mockAction ?? "" : "";
      if (!(action in PANEL_LABELS)) {
        continue;
      }
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      // A close button sitting inside the panel it dismisses is not a toggle:
      // it only ever closes, so it says so and keeps no pressed state.
      const inside = button.closest(`[data-mock-panel="${action}"]`) !== null;
      const labels = PANEL_LABELS[/** @type {keyof typeof PANEL_LABELS} */ (action)];
      if (inside) {
        const label = action === "browser" ? "Hide browser" : "Hide artifact tray";
        button.setAttribute("aria-label", label);
        button.setAttribute("title", label);
        button.addEventListener("click", () => setPanel(action, false));
        continue;
      }
      const existing = triggers.get(action) ?? [];
      existing.push(button);
      triggers.set(action, existing);
      const open = isOpen(action);
      button.classList.toggle("is-active", open);
      button.setAttribute("aria-pressed", String(open));
      button.setAttribute("aria-label", open ? labels[1] : labels[0]);
      button.setAttribute("title", open ? labels[1] : labels[0]);
      button.addEventListener("click", () => togglePanel(action));
    }

    // Saved prompts drop into the composer, which is where they are useful.
    for (const node of [...mockup.querySelectorAll("[data-mock-prompt]")]) {
      const text = node instanceof HTMLElement ? node.dataset.mockPrompt ?? "" : "";
      const button = promote(node, "button");
      if (!button || !text) {
        continue;
      }
      button.addEventListener("click", () => {
        const field = composerField();
        setPanel("prompt-library", false);
        if (field instanceof HTMLTextAreaElement) {
          field.value = text;
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.focus();
        }
        announce("Prompt inserted into the composer.");
      });
    }

    // Filtering for real: the field would otherwise promise a search it does
    // not perform.
    const search = mockup.querySelector(".prompt-library-search");
    if (search instanceof HTMLInputElement) {
      search.addEventListener("input", () => {
        const needle = search.value.trim().toLowerCase();
        for (const item of mockup.querySelectorAll(".prompt-library-item")) {
          const matches = (item.textContent ?? "").toLowerCase().includes(needle);
          item.toggleAttribute("hidden", !matches);
        }
        for (const section of mockup.querySelectorAll(".prompt-library-section")) {
          const visible = [...section.querySelectorAll(".prompt-library-item")].some(
            (item) => !item.hasAttribute("hidden"),
          );
          const note = section.querySelector(":scope > .prompt-library-empty");
          if (note instanceof HTMLElement) {
            // An unmatched section says "No matches", the same copy as the app.
            // A section that still has a row keeps that note hidden.
            note.hidden = visible;
          }
        }
      });
    }

    // The address is an input in the current chrome and was a text node in
    // older replicas. Write whichever one is on the page.
    /** @param {Element} address */
    function browserAddressText(address) {
      return address instanceof HTMLInputElement ? address.value : address.textContent || "";
    }
    /**
     * @param {Element} address
     * @param {string} text
     */
    function setBrowserAddress(address, text) {
      if (address instanceof HTMLInputElement) {
        address.value = text;
      } else {
        address.textContent = text;
      }
    }

    // Opening an artifact hands it to the browser overlay while leaving the
    // tray available for opening another file.
    for (const node of [...mockup.querySelectorAll("[data-mock-artifact]")]) {
      const name = node instanceof HTMLElement ? node.dataset.mockArtifact ?? "" : "";
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      button.setAttribute("aria-label", `Open ${name} in the browser`);
      button.addEventListener("click", () => {
        const address = mockup.querySelector("[data-mock-browser-url]");
        if (address) {
          // Keep whatever origin the markup rendered rather than hardcoding one
          // here; the address is the data file's to choose.
          const origin = browserAddressText(address).split("/")[0];
          setBrowserAddress(address, `${origin}/${name}`);
        }
        showBrowserPage("default");
        setPanel("browser", true);
        announce(`Opened ${name} in the browser.`);
      });
    }

    // Visualization attachments are transcript-native controls, but v1 hands
    // their local HTML fragment to the same sandboxed browser overlay as the
    // desktop app. Keep them separate from the artifact tray: opening one does
    // not claim that qmux registered another artifact.
    for (const node of [...mockup.querySelectorAll("[data-mock-visualization]")]) {
      const file = node instanceof HTMLElement ? node.dataset.mockVisualization ?? "" : "";
      const title =
        node instanceof HTMLElement
          ? node.dataset.mockVisualizationTitle ?? "Visualization"
          : "Visualization";
      const button = promote(node, "button");
      if (!button || !file) {
        continue;
      }
      button.setAttribute("aria-label", `Open visualization: ${title}`);
      button.setAttribute("title", `Open ${title}`);
      button.addEventListener("click", () => {
        const address = mockup.querySelector("[data-mock-browser-url]");
        if (address) {
          const origin = browserAddressText(address).split("/")[0];
          setBrowserAddress(address, `${origin}/designs/${file}`);
        }
        showBrowserPage("visualization");
        setPanel("browser", true);
        announce(`Opened ${title} in the browser.`);
      });
    }

    // The journal is a feed of current and past notifications. Marking read is
    // immediate; clearing asks first. The checkbox only mutes overlay toasts,
    // which the replica does not render — the control still has to work.
    const logUnread = mockup.querySelector("[data-mock-log-unread]");
    const logEmpty = mockup.querySelector(".notification-journal-empty");
    const logMarkAllNode = mockup.querySelector("[data-mock-log-mark-all]");
    const logMarkAll = logMarkAllNode ? promote(logMarkAllNode, "button") : null;
    const logShowNode = mockup.querySelector("[data-mock-log-show]");
    const logShow = logShowNode ? promote(logShowNode, "button") : null;
    const logConfirm = mockup.querySelector("[data-mock-log-confirm]");
    const logConfirmMessage = mockup.querySelector("[data-mock-log-confirm-message]");
    const logConfirmCancelNode = mockup.querySelector("[data-mock-log-confirm-cancel]");
    const logConfirmOkNode = mockup.querySelector("[data-mock-log-confirm-ok]");
    const logConfirmCancel = logConfirmCancelNode ? promote(logConfirmCancelNode, "button") : null;
    const logConfirmOk = logConfirmOkNode ? promote(logConfirmOkNode, "button") : null;
    /** @type {HTMLElement | null} */
    let pendingClear = null;

    function logItems() {
      return /** @type {HTMLElement[]} */ (
        [...mockup.querySelectorAll("[data-mock-log-item]")].filter(
          (item) => item instanceof HTMLElement,
        )
      );
    }

    function syncJournalChrome() {
      const unread = logItems().some((item) => item.classList.contains("is-unread"));
      if (logUnread instanceof HTMLElement) {
        logUnread.hidden = !unread;
      }
      if (logMarkAll instanceof HTMLButtonElement) {
        logMarkAll.disabled = !unread;
      }
      if (logEmpty instanceof HTMLElement) {
        logEmpty.hidden = logItems().length > 0;
      }
    }

    /** @param {HTMLElement} item */
    function markLogItemRead(item) {
      item.classList.remove("is-unread");
      item.querySelector("[data-mock-log-dot]")?.remove();
      item.querySelector("[data-mock-log-read]")?.remove();
      syncJournalChrome();
    }

    /** @param {boolean} open */
    function setLogConfirmOpen(open) {
      if (!(logConfirm instanceof HTMLElement)) {
        return;
      }
      logConfirm.hidden = !open;
      logConfirm.toggleAttribute("inert", !open);
      if (!open) {
        pendingClear = null;
      }
    }

    if (logShow instanceof HTMLElement) {
      logShow.addEventListener("click", () => {
        const on = logShow.getAttribute("aria-checked") !== "true";
        logShow.setAttribute("aria-checked", String(on));
        logShow.classList.toggle("is-off", !on);
        const check = logShow.querySelector(".lucide");
        if (check instanceof SVGElement) {
          check.toggleAttribute("hidden", !on);
        }
        announce(on ? "Overlay toasts on." : "Overlay toasts off.");
      });
    }

    if (logMarkAll instanceof HTMLElement) {
      logMarkAll.addEventListener("click", () => {
        for (const item of logItems()) {
          markLogItemRead(item);
        }
        announce("All notifications marked read.");
      });
    }

    for (const node of [...mockup.querySelectorAll("[data-mock-log-read]")]) {
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      button.addEventListener("click", () => {
        const item = button.closest("[data-mock-log-item]");
        if (item instanceof HTMLElement) {
          markLogItemRead(item);
        }
      });
    }

    for (const node of [...mockup.querySelectorAll("[data-mock-log-open]")]) {
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      button.addEventListener("click", () => {
        const item = button.closest("[data-mock-log-item]");
        if (item instanceof HTMLElement) {
          markLogItemRead(item);
        }
        setPanel("journal", false);
        announce("Opened the pane.");
      });
    }

    for (const node of [...mockup.querySelectorAll("[data-mock-log-clear]")]) {
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      button.addEventListener("click", () => {
        const item = button.closest("[data-mock-log-item]");
        if (!(item instanceof HTMLElement) || !(logConfirmMessage instanceof HTMLElement)) {
          return;
        }
        const title = item.querySelector("strong")?.textContent ?? "this notification";
        logConfirmMessage.textContent = `Clear “${title}”? This cannot be undone.`;
        pendingClear = item;
        setLogConfirmOpen(true);
      });
    }

    logConfirmCancel?.addEventListener("click", () => setLogConfirmOpen(false));
    logConfirmOk?.addEventListener("click", () => {
      pendingClear?.remove();
      setLogConfirmOpen(false);
      syncJournalChrome();
      announce("Notification cleared.");
    });
    if (logConfirm instanceof HTMLElement) {
      logConfirm.addEventListener("mousedown", (event) => {
        if (event.target === logConfirm) {
          setLogConfirmOpen(false);
        }
      });
    }
    syncJournalChrome();

    // The empty state has to follow the queue, which is another feature's
    // business — so watch the stack rather than reaching into it.
    const stack = mockup.querySelector(".queued-turn-stack");
    if (stack && typeof MutationObserver === "function") {
      new MutationObserver(syncQueueEmptyState).observe(stack, { childList: true });
    }

    // A popover closes on Escape and on a click outside it.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") {
        return;
      }
      if (logConfirm instanceof HTMLElement && !logConfirm.hidden) {
        setLogConfirmOpen(false);
        return;
      }
      for (const name of POPOVER_PANELS) {
        setPanel(name, false);
      }
    });
    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      if (logConfirm instanceof HTMLElement && !logConfirm.hidden) {
        return;
      }
      for (const name of POPOVER_PANELS) {
        const panel = panels.get(name);
        if (!panel || panel.hidden || panel.contains(target)) {
          continue;
        }
        if (target.closest(`[data-mock-action="${name}"]`)) {
          continue;
        }
        setPanel(name, false);
      }
    });

    return { syncQueueEmptyState, togglePanel, isOpen };
  }

  // --------------------------------------------------------------- images

  function createImageLightbox() {
    const foundLightbox = mockup.querySelector("[data-mock-image-lightbox]");
    const foundImage = foundLightbox?.querySelector("[data-mock-image-full]");
    const closeNode = foundLightbox?.querySelector("[data-mock-image-close]");
    const thumbnailNodes = [...mockup.querySelectorAll("[data-mock-image-src]")];
    if (
      !(foundLightbox instanceof HTMLElement) ||
      !(foundImage instanceof HTMLImageElement) ||
      !closeNode ||
      thumbnailNodes.length === 0
    ) {
      return null;
    }

    const lightbox = foundLightbox;
    const fullImage = foundImage;
    const promotedCloseButton = promote(closeNode, "button");
    if (!promotedCloseButton) {
      return null;
    }
    const closeButton = /** @type {HTMLElement} */ (promotedCloseButton);
    closeButton.setAttribute("aria-label", "Close image");
    closeButton.setAttribute("title", "Close image");

    /** @type {HTMLElement | null} */
    let opener = null;
    /** @type {Element[]} */
    let inertedByLightbox = [];

    function close() {
      if (lightbox.hidden) {
        return;
      }
      lightbox.hidden = true;
      for (const child of inertedByLightbox) {
        child.removeAttribute("inert");
      }
      inertedByLightbox = [];
      opener?.focus();
      opener = null;
      announce("Image closed.");
    }

    /** @param {HTMLElement} trigger */
    function open(trigger) {
      const src = trigger.dataset.mockImageSrc ?? "";
      const alt = trigger.dataset.mockImageAlt ?? "Transcript image";
      if (!src) {
        return;
      }
      opener = trigger;
      fullImage.src = src;
      fullImage.alt = alt;
      lightbox.setAttribute("aria-label", alt);
      lightbox.hidden = false;
      for (const child of mockup.children) {
        if (child !== lightbox && !child.hasAttribute("inert")) {
          child.setAttribute("inert", "");
          inertedByLightbox.push(child);
        }
      }
      closeButton.focus();
      announce("Image opened at full resolution.");
    }

    for (const node of thumbnailNodes) {
      const button = promote(node, "button");
      if (!button) {
        continue;
      }
      const alt = button.dataset.mockImageAlt ?? "Transcript image";
      button.setAttribute("aria-label", `Open image: ${alt}`);
      button.setAttribute("title", "Open full-size image");
      button.setAttribute("aria-haspopup", "dialog");
      button.addEventListener("click", () => open(button));
    }

    closeButton.addEventListener("click", close);
    lightbox.addEventListener("click", (event) => {
      if (event.target === lightbox) {
        close();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !lightbox.hidden) {
        close();
      }
    });

    return {};
  }

  // ---------------------------------------------------------------- groups

  function createGroups() {
    const list = mockup.querySelector(".pane-list");
    if (!list) {
      return null;
    }
    const groups = [...list.querySelectorAll(".pane-group")];
    if (groups.length === 0) {
      return null;
    }

    for (const group of groups) {
      const name = group.querySelector(".pane-group-name");
      const label = name ? name.textContent || "project" : "project";
      const toggle = promote(group.querySelector(".pane-group-collapse-button"), "button");
      if (!toggle) {
        continue;
      }
      toggle.setAttribute("aria-label", `${label} agents`);
      toggle.setAttribute("aria-expanded", String(!group.classList.contains("is-collapsed")));
      const menu = group.querySelector(".pane-group-menu-button");
      if (menu) {
        menu.setAttribute("aria-hidden", "true");
      }
      const header = group.querySelector(".pane-group-header");
      if (header instanceof HTMLElement) {
        header.classList.add("mock-live");
      }
    }

    // One delegated listener: a click anywhere on a group header toggles it, and
    // the toggle button's own click bubbles into the same path.
    list.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const header = target.closest(".pane-group-header");
      const group = header ? header.closest(".pane-group") : null;
      if (!group) {
        return;
      }
      const collapsed = group.classList.toggle("is-collapsed");
      const toggle = group.querySelector(".pane-group-collapse-button");
      if (toggle) {
        toggle.setAttribute("aria-expanded", String(!collapsed));
      }
    });
    return {};
  }

  // --------------------------------------------------------------- sessions

  /**
   * Each visible sidebar row owns a complete terminal/transcript pair in the
   * server-rendered markup. Switching is only a hidden-state toggle, so it is
   * instant and still leaves a useful default session when JavaScript is off.
   * @param {ReturnType<typeof createReplay>} replay
   */
  function createSessions(replay) {
    const rows = [...mockup.querySelectorAll("[data-mock-session-tab]")];
    const views = [...mockup.querySelectorAll("[data-mock-session-view]")];
    if (rows.length === 0 || views.length === 0) {
      return null;
    }

    /** @param {Element} row */
    function select(row) {
      if (row.classList.contains("is-selected")) {
        return;
      }
      replay?.skip();
      const sessionId =
        row instanceof HTMLElement ? row.dataset.mockSessionTab ?? "" : "";
      if (!sessionId) {
        return;
      }

      for (const candidate of rows) {
        const selected = candidate === row;
        candidate.classList.toggle("is-selected", selected);
        const button = candidate.querySelector(".pane-tab");
        button?.setAttribute("aria-pressed", String(selected));
      }
      for (const view of views) {
        if (view instanceof HTMLElement) {
          view.hidden = view.dataset.mockSessionView !== sessionId;
        }
      }
      const sessionLabel = mockup.querySelector(".turn-pane-session");
      if (sessionLabel && row instanceof HTMLElement && row.dataset.mockSessionLabel) {
        sessionLabel.textContent = row.dataset.mockSessionLabel;
        sessionLabel.closest("[data-mock-menu-trigger]")?.setAttribute("title", `Session actions — ${row.dataset.mockSessionLabel}`);
      }
      const activeGroup = row.closest(".pane-group");
      for (const group of mockup.querySelectorAll(".pane-group")) {
        group.classList.toggle("is-active-group", group === activeGroup);
      }

      // The initial artifact tray describes the default qmux session. Close
      // it on a session change instead of showing those files beside another
      // project's transcript.
      const artifactTray = mockup.querySelector('[data-mock-panel="artifacts"]');
      if (artifactTray instanceof HTMLElement) {
        artifactTray.hidden = true;
        artifactTray.setAttribute("inert", "");
      }
      for (const trigger of mockup.querySelectorAll('[data-mock-action="artifacts"]')) {
        if (trigger.closest('[data-mock-panel="artifacts"]')) {
          continue;
        }
        trigger.classList.remove("is-active");
        trigger.setAttribute("aria-pressed", "false");
        trigger.setAttribute("aria-label", "Show the artifact tray");
        trigger.setAttribute("title", "Show the artifact tray");
      }

      mockup.dispatchEvent(new CustomEvent("mock-session-change", { detail: { sessionId } }));
      const working = row instanceof HTMLElement && row.dataset.mockSessionStatus === "active";
      if (working && !reducedMotion.matches) {
        void replay?.play();
      } else {
        replay?.skip();
      }
      const title = row.querySelector(".pane-tab-title")?.textContent?.trim() || sessionId;
      announce(`Opened ${title}.`);
    }

    for (const row of rows) {
      const title = row.querySelector(".pane-tab-title")?.textContent?.trim() || "session";
      const button = promote(row.querySelector(".pane-tab"), "button");
      if (!button) {
        continue;
      }
      button.setAttribute("aria-label", `Open session: ${title}`);
      button.setAttribute("aria-pressed", String(row.classList.contains("is-selected")));
      button.addEventListener("click", () => select(row));
    }
    return {};
  }

  // ------------------------------------------------------------------ menus

  function createMenus() {
    /** @type {HTMLElement | null} */
    let activeMenu = null;
    /** @type {HTMLElement | null} */
    let activeTrigger = null;

    /**
     * Pin an open menu to its trigger the way the app's placePanePopover does:
     * right-aligned so it grows toward the pane's center, opening above the
     * composer trigger or below a message's, flipping to whichever side has
     * room, and clamped inside the turn pane so no edge ever cuts it.
     * @param {HTMLElement} menu
     * @param {HTMLElement} trigger
     */
    function placeMenu(menu, trigger) {
      const composer = menu.dataset.mockMenu === "composer";
      const gap = composer ? 5 : 4;
      const margin = 8;
      const pane = trigger.closest(".turn-pane");
      const bounds = (pane ?? mockup).getBoundingClientRect();
      const origin = mockup.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;

      let left = Math.max(
        bounds.left + margin,
        Math.min(triggerRect.right - width, bounds.right - margin - width),
      );

      const roomAbove = Math.max(0, triggerRect.top - gap - bounds.top);
      const roomBelow = Math.max(0, bounds.bottom - (triggerRect.bottom + gap));
      let above = composer;
      if (above && height > roomAbove && roomBelow > roomAbove) {
        above = false;
      } else if (!above && height > roomBelow && roomAbove > roomBelow) {
        above = true;
      }

      const maxHeight = above ? roomAbove : roomBelow;
      const top = above
        ? triggerRect.top - gap - Math.min(height, maxHeight)
        : triggerRect.bottom + gap;

      menu.style.left = `${Math.round(left - origin.left)}px`;
      menu.style.top = `${Math.round(top - origin.top)}px`;
      menu.style.maxHeight = `${Math.floor(maxHeight)}px`;
      menu.style.maxWidth = `${Math.floor(bounds.right - bounds.left - margin * 2)}px`;
    }

    /**
     * @param {HTMLElement} menu
     * @param {HTMLElement} trigger
     * @param {boolean} open
     */
    function setOpen(menu, trigger, open) {
      if (open && activeMenu && activeMenu !== menu && activeTrigger) {
        setOpen(activeMenu, activeTrigger, false);
      }
      menu.hidden = !open;
      menu.toggleAttribute("inert", !open);
      trigger.classList.toggle("is-active", open);
      trigger.setAttribute("aria-expanded", String(open));
      if (open) {
        const pin = menu.querySelector('[data-mock-menu-action="pin-user-message"]');
        const timeline = mockup.querySelector('.turn-timeline[data-mock-session-view]:not([hidden])');
        if (pin && timeline) {
          const pinned = timeline.getAttribute("data-mock-pinned-user") === "true";
          pin.setAttribute("aria-checked", String(pinned));
          pin.classList.toggle("is-selected", pinned);
        }
        placeMenu(menu, trigger);
        activeMenu = menu;
        activeTrigger = trigger;
        const first = menu.querySelector('button:not(:disabled)');
        if (first instanceof HTMLElement) first.focus();
      } else if (activeMenu === menu) {
        activeMenu = null;
        activeTrigger = null;
      }
    }

    let triggerCount = 0;
    for (const node of [...mockup.querySelectorAll("[data-mock-menu-trigger]")]) {
      const parent = node.parentElement;
      const menu = parent ? parent.querySelector("[data-mock-menu]") : null;
      if (!(menu instanceof HTMLElement)) {
        continue;
      }
      const trigger = promote(node, "button");
      if (!trigger) {
        continue;
      }
      triggerCount += 1;
      const label = menu.dataset.mockMenu === "composer" ? "More actions" : menu.dataset.mockMenu === "session" ? "Session actions" : "Message options";
      trigger.setAttribute("aria-label", label);
      trigger.setAttribute("title", label);
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
      menu.hidden = true;
      menu.setAttribute("inert", "");
      // Portal out of the panes: both the composer rail and the scrolling
      // transcript clip their overflow, and a menu anchored inside them opens
      // with its far edge cut off. From the mockup root, placeMenu owns the
      // geometry instead.
      mockup.append(menu);
      trigger.addEventListener("click", () => setOpen(menu, trigger, menu.hidden));

      for (const itemNode of [...menu.querySelectorAll("[data-mock-menu-item]")]) {
        const item = promote(itemNode, "button");
        if (!(item instanceof HTMLButtonElement)) {
          continue;
        }
        if (item.getAttribute("aria-disabled") === "true") {
          item.disabled = true;
          continue;
        }
        // A selection dismisses the simulated menu but deliberately performs no
        // clipboard, publishing, title, prompt, or session operation.
        item.addEventListener("click", () => {
          if (item.dataset.mockMenuAction === "queue-split" && panels) {
            panels.togglePanel("queue-split");
            const split = panels.isOpen("queue-split");
            item.setAttribute("aria-checked", String(split));
            item.classList.toggle("is-selected", split);
          }
          if (item.dataset.mockMenuAction === "pin-user-message") {
            const timeline = mockup.querySelector('.turn-timeline[data-mock-session-view]:not([hidden])');
            if (timeline) {
              const pinned = timeline.getAttribute("data-mock-pinned-user") !== "true";
              timeline.setAttribute("data-mock-pinned-user", String(pinned));
              item.setAttribute("aria-checked", String(pinned));
              item.classList.toggle("is-selected", pinned);
              announce(pinned ? "User message pinned in this panel." : "User message unpinned in this panel.");
            }
          }
          setOpen(menu, trigger, false);
          trigger.focus();
        });
      }
    }

    if (triggerCount === 0) {
      return null;
    }

    document.addEventListener("keydown", (event) => {
      if (!activeMenu || !activeTrigger) return;
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") event.preventDefault();
        const trigger = activeTrigger;
        setOpen(activeMenu, trigger, false);
        trigger.focus();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        const items = [...activeMenu.querySelectorAll('button:not(:disabled)')];
        const index = document.activeElement ? items.indexOf(document.activeElement) : -1;
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        if (items[next] instanceof HTMLElement) {
          event.preventDefault();
          items[next].focus();
        }
      }
    });
    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (
        activeMenu &&
        activeTrigger &&
        target instanceof Node &&
        !activeMenu.contains(target) &&
        !activeTrigger.contains(target)
      ) {
        setOpen(activeMenu, activeTrigger, false);
      }
    });

    return {};
  }

  // ---------------------------------------------------------- sidebar-menus

  function createSidebarMenus() {
    const paneList = mockup.querySelector(".pane-list");
    const menus = [
      ...mockup.querySelectorAll("[data-mock-tab-menu], [data-mock-group-menu]"),
    ].filter((menu) => menu instanceof HTMLElement);
    if (!paneList || menus.length === 0) {
      return null;
    }

    // Prefer the stable group key. The visible name can be `name@host`, which
    // no longer matches `data-mock-group-menu`.
    /** @param {Element} section */
    function groupKey(section) {
      if (section instanceof HTMLElement && section.dataset.mockGroup) {
        return section.dataset.mockGroup;
      }
      return section.querySelector(".pane-group-name")?.textContent?.trim() ?? "";
    }

    /** @type {Map<string, Element>} */
    const groupSectionByName = new Map();
    for (const section of mockup.querySelectorAll(".pane-group")) {
      const name = groupKey(section);
      if (name && !groupSectionByName.has(name)) {
        groupSectionByName.set(name, section);
      }
    }

    /** @type {HTMLElement | null} */
    let openMenu = null;
    /** @type {HTMLElement | null} */
    let openTrigger = null;

    /** @param {boolean} refocus */
    function close(refocus) {
      if (openMenu) {
        openMenu.hidden = true;
        openMenu = null;
      }
      if (openTrigger) {
        openTrigger.setAttribute("aria-expanded", "false");
        if (refocus) {
          openTrigger.focus();
        }
        openTrigger = null;
      }
    }

    /**
     * The collapse item mirrors the group's live state — the app keeps its
     * menu open across a collapse and flips the item in place.
     * @param {HTMLElement} menu
     */
    function syncCollapseItem(menu) {
      const name = menu.dataset.mockGroupMenu ?? "";
      const item = menu.querySelector("[data-mock-menu-collapse]");
      const section = groupSectionByName.get(name);
      if (!(item instanceof HTMLElement) || !(section instanceof Element)) {
        return;
      }
      const collapsed = section.classList.contains("is-collapsed");
      const show = (/** @type {string} */ selector, /** @type {boolean} */ visible) => {
        const node = item.querySelector(selector);
        if (node instanceof HTMLElement) {
          node.hidden = !visible;
        }
      };
      show(".mock-menu-icon-expand", collapsed);
      show(".mock-menu-icon-collapse", !collapsed);
      show(".mock-menu-label-expand", collapsed);
      show(".mock-menu-label-collapse", !collapsed);
      show(".context-menu-shortcut-options", collapsed);
      show(".mock-menu-keycap", !collapsed);
    }

    /**
     * Positions at window coordinates already relative to the replica, then
     * clamps inside it — the app's clampContextMenuToViewport.
     * @param {HTMLElement} menu
     * @param {number} x
     * @param {number} y
     * @param {HTMLElement | null} trigger
     */
    function open(menu, x, y, trigger) {
      close(openTrigger != null);
      syncCollapseItem(menu);
      menu.hidden = false;
      const width = mockup.clientWidth;
      const height = mockup.clientHeight;
      menu.style.left = `${Math.max(8, Math.min(x, width - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(y, height - menu.offsetHeight - 8))}px`;
      openMenu = menu;
      openTrigger = trigger;
    }

    // Right-click: a tab opens its own details menu; anywhere else in a group
    // opens that group's menu. The tab row wins, as the app's stopPropagation
    // makes it.
    paneList.addEventListener("contextmenu", (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !(event instanceof MouseEvent)) {
        return;
      }
      const rect = mockup.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const row = target.closest(".pane-tab-row");
      if (row instanceof HTMLElement) {
        const sessionId = row.dataset.mockSessionTab ?? "";
        const menu = sessionId
          ? mockup.querySelector(`[data-mock-tab-menu="${sessionId}"]`)
          : null;
        if (menu instanceof HTMLElement) {
          event.preventDefault();
          open(menu, x, y, null);
        }
        return;
      }
      const section = target.closest(".pane-group");
      if (!section) {
        return;
      }
      const name = groupKey(section);
      const menu = name ? mockup.querySelector(`[data-mock-group-menu="${name}"]`) : null;
      if (menu instanceof HTMLElement) {
        event.preventDefault();
        open(menu, x, y, null);
      }
    });

    // The … button toggles its group's menu, anchored past its corner.
    for (const node of [...mockup.querySelectorAll(".pane-group-menu-button")]) {
      const section = node.closest(".pane-group");
      const name = section ? groupKey(section) : "";
      const menu = name ? mockup.querySelector(`[data-mock-group-menu="${name}"]`) : null;
      const button = promote(node, "button");
      if (!button || !(menu instanceof HTMLElement)) {
        continue;
      }
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-label", "Group options");
      button.setAttribute("title", "Group options");
      button.addEventListener("click", (event) => {
        // The groups feature's delegated header click collapses the group;
        // the app's … button stops propagation for the same reason.
        event.stopPropagation();
        if (openMenu === menu) {
          close(true);
          return;
        }
        const rect = mockup.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        open(menu, buttonRect.right - rect.left, buttonRect.bottom - rect.top + 2, button);
        button.setAttribute("aria-expanded", String(openMenu === menu));
      });
    }

    // Every item dismisses except the collapse toggle, which works and keeps
    // the menu up — this is a tour, not a session-management surface.
    for (const menu of menus) {
      if (!(menu instanceof HTMLElement)) {
        continue;
      }
      menu.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const item = target.closest("[data-mock-context-item]");
        if (!(item instanceof HTMLElement)) {
          return;
        }
        if (item.hasAttribute("data-mock-menu-collapse")) {
          const section = groupSectionByName.get(menu.dataset.mockGroupMenu ?? "");
          if (section instanceof HTMLElement) {
            const collapsed = section.classList.toggle("is-collapsed");
            const toggleButton = section.querySelector(".pane-group-collapse-button");
            toggleButton?.setAttribute("aria-expanded", String(!collapsed));
            syncCollapseItem(menu);
            announce(
              `${menu.dataset.mockGroupMenu} agents ${collapsed ? "collapsed" : "expanded"}.`,
            );
          }
          return;
        }
        close(true);
      });
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && openMenu) {
        close(openTrigger != null);
      }
    });

    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (
        openMenu &&
        target instanceof Element &&
        !openMenu.contains(target) &&
        !(openTrigger && openTrigger.contains(target))
      ) {
        close(false);
      }
    });

    // A scrolling sidebar leaves the menu pointing at nothing.
    paneList.addEventListener("scroll", () => close(false), { passive: true });

    return {};
  }

  // --------------------------------------------------------------- research

  const PIN_ICON_12 =
    '<svg class="lucide" xmlns="http://www.w3.org/2000/svg" width="12" height="12" ' +
    'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';

  const PIN_ICON_13 = PIN_ICON_12.replace(/width="12" height="12"/, 'width="13" height="13"');

  /**
   * Agents mode. Both Terminal and Agents stages ship inside the same
   * window behind the unified top titlebar. Agents opens on the sidebar-free
   * Editorial Stream Feed with a responsive Right Pinned Rail, live filtering
   * & search, live pin/unpin, inline question composer, and clickable cards
   * opening the full document or Recent Activity view with Back/Forward history.
   */
  function createResearch() {
    const shellNode = mockup.querySelector(".app-shell");
    const toggleNode = mockup.querySelector(".app-titlebar [data-mock-mode-toggle]");
    const feedNode = mockup.querySelector("[data-mock-research-feed]");
    const readerNode = mockup.querySelector("[data-mock-research-reader]");
    const views = /** @type {HTMLElement[]} */ (
      [...mockup.querySelectorAll("[data-mock-research-doc]")]
    );
    if (
      !(shellNode instanceof HTMLElement) ||
      !(toggleNode instanceof HTMLElement) ||
      !(feedNode instanceof HTMLElement) ||
      !(readerNode instanceof HTMLElement) ||
      views.length === 0
    ) {
      return null;
    }
    const shell = shellNode;
    const feed = feedNode;
    const reader = readerNode;
    const feedColumn = mockup.querySelector("[data-mock-research-feed-column]");
    const pinnedDock = mockup.querySelector("[data-mock-research-pinned-dock]");
    const pinnedGrid = mockup.querySelector("[data-mock-research-pinned-grid]");
    const searchWrap = mockup.querySelector("[data-mock-research-search-wrap]");
    const emptyState = mockup.querySelector("[data-mock-research-empty]");
    const crumb = mockup.querySelector("[data-mock-research-crumb]");
    const threadCount = mockup.querySelector("[data-mock-research-thread-count]");

    toggleNode.setAttribute("role", "tablist");
    toggleNode.setAttribute("aria-label", "Workspace mode");

    /** @type {HTMLElement[]} */
    const tabs = [];
    /** @type {string[]} */
    const history = ["feed"];
    let historyIndex = 0;
    let activeView = "feed";
    let activeFilter = "all";
    let searchQuery = "";
    let createdCount = 0;

    /** @returns {HTMLElement[]} */
    function allFeedItems() {
      return /** @type {HTMLElement[]} */ (
        [...feed.querySelectorAll("[data-mock-research-item]")].filter(
          (node) => node instanceof HTMLElement,
        )
      );
    }

    /** @param {string} id */
    function findFeedItem(id) {
      return allFeedItems().find((item) => item.dataset.mockResearchItem === id) ?? null;
    }

    function syncTitlebarSlots() {
      const isResearch = shell.classList.contains("is-research-mode");
      for (const slot of mockup.querySelectorAll("[data-mock-titlebar-for]")) {
        if (!(slot instanceof HTMLElement)) {
          continue;
        }
        const owner = slot.dataset.mockTitlebarFor;
        if (slot === searchWrap) {
          slot.hidden = !isResearch || activeView !== "feed";
        } else {
          slot.hidden = owner !== (isResearch ? "research" : "terminal");
        }
      }
    }

    const backButton = promote(mockup.querySelector("[data-mock-research-back]"), "button");
    const forwardButton = promote(mockup.querySelector("[data-mock-research-forward]"), "button");
    const backToFeedButton = promote(
      mockup.querySelector("[data-mock-research-back-feed]"),
      "button",
    );
    const docPinButton = promote(mockup.querySelector("[data-mock-research-doc-pin]"), "button");

    function syncHistoryButtons() {
      if (backButton instanceof HTMLButtonElement) {
        const disabled = historyIndex <= 0;
        backButton.disabled = disabled;
        backButton.classList.toggle("is-disabled", disabled);
      }
      if (forwardButton instanceof HTMLButtonElement) {
        const disabled = historyIndex >= history.length - 1;
        forwardButton.disabled = disabled;
        forwardButton.classList.toggle("is-disabled", disabled);
      }
    }

    function syncDocPinButton() {
      if (!(docPinButton instanceof HTMLElement)) {
        return;
      }
      if (activeView === "feed" || activeView === "journal") {
        docPinButton.hidden = true;
        return;
      }
      const item = findFeedItem(activeView);
      const archived = item?.dataset.mockResearchArchived === "true";
      const pinned = item?.dataset.mockResearchPinned === "true";
      docPinButton.hidden = archived;
      docPinButton.classList.toggle("is-pinned", pinned);
      docPinButton.setAttribute("aria-pressed", String(pinned));
      docPinButton.setAttribute("aria-label", pinned ? "Unpin" : "Pin");
      docPinButton.setAttribute("title", pinned ? "Unpin" : "Pin");
    }

    /**
     * @param {string} viewId
     * @param {{ push?: boolean }} [options]
     */
    function navigateTo(viewId, options = {}) {
      const push = options.push !== false;
      if (push && viewId !== history[historyIndex]) {
        history.splice(historyIndex + 1);
        history.push(viewId);
        historyIndex = history.length - 1;
      }
      activeView = viewId;
      const isFeed = viewId === "feed";
      feed.hidden = !isFeed;
      reader.hidden = isFeed;
      if (!isFeed) {
        for (const view of views) {
          view.hidden = view.dataset.mockResearchDoc !== viewId;
          if (!view.hidden) {
            view.scrollTop = 0;
          }
        }
        const item = findFeedItem(viewId);
        if (item && item.dataset.mockResearchUnread === "true") {
          item.dataset.mockResearchUnread = "false";
          item.querySelector(".research-feed-status-dot.is-unseen")?.remove();
          syncCountsAndVisibility();
        }
        const title =
          viewId === "journal"
            ? "Recent Activity"
            : item?.dataset.mockResearchTitle || viewId;
        if (crumb) {
          crumb.textContent = title;
        }
        if (threadCount) {
          threadCount.textContent = item?.dataset.mockResearchThread || "";
        }
        announce(`Opened ${title}.`);
      } else {
        announce("Returned to Agents feed.");
      }
      syncHistoryButtons();
      syncDocPinButton();
      syncTitlebarSlots();
    }

    backButton?.addEventListener("click", () => {
      if (historyIndex > 0) {
        historyIndex -= 1;
        navigateTo(history[historyIndex], { push: false });
      }
    });

    forwardButton?.addEventListener("click", () => {
      if (historyIndex < history.length - 1) {
        historyIndex += 1;
        navigateTo(history[historyIndex], { push: false });
      }
    });

    backToFeedButton?.addEventListener("click", () => navigateTo("feed"));
    docPinButton?.addEventListener("click", () => {
      if (activeView !== "feed" && activeView !== "journal") {
        togglePin(activeView);
      }
    });

    /** @param {string} mode */
    function setMode(mode) {
      const alreadyResearch = shell.classList.contains("is-research-mode");
      if (mode === "research" && alreadyResearch && activeView !== "feed") {
        navigateTo("feed");
        return;
      }
      shell.classList.toggle("is-research-mode", mode === "research");
      for (const tab of tabs) {
        const selected = tab.dataset.mockMode === mode;
        tab.classList.toggle("is-selected", selected);
        tab.setAttribute("aria-selected", String(selected));
      }
      syncTitlebarSlots();
      announce(
        mode === "research"
          ? "Agents mode: editorial stream of agent questions."
          : "Terminal mode: projects, terminals, and live transcript.",
      );
    }

    for (const node of [...toggleNode.children]) {
      const mode = node instanceof HTMLElement ? node.dataset.mockMode ?? "" : "";
      const tab = promote(node, "button");
      if (!tab || !mode) {
        continue;
      }
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(tab.classList.contains("is-selected")));
      tab.addEventListener("click", () => setMode(mode));
      tabs.push(tab);
    }

    /** @param {HTMLElement} card */
    function wirePinnedCard(card) {
      const id = card.dataset.mockPinnedCard ?? "";
      const main = promote(card.querySelector(".research-pinned-card-main"), "button");
      if (main && id) {
        const title = main.dataset.mockResearchTitle || id;
        main.setAttribute("aria-label", `Open ${title}`);
        main.addEventListener("click", () => navigateTo(id));
      }
      const unpin = promote(card.querySelector("[data-mock-research-pin]"), "button");
      if (unpin && id) {
        unpin.setAttribute("aria-label", "Unpin");
        unpin.setAttribute("title", "Unpin");
        unpin.addEventListener("click", (event) => {
          event.stopPropagation();
          togglePin(id);
        });
      }
    }

    /** @param {HTMLElement} item */
    function buildPinnedCardFor(item) {
      const id = item.dataset.mockResearchItem ?? "";
      const title = item.dataset.mockResearchTitle || id;
      const thread = item.dataset.mockResearchThread || "";
      const question = item.querySelector(".research-feed-question")?.textContent?.trim() || title;
      const preview = item.querySelector(".research-feed-preview")?.textContent?.trim() || "";
      const workspace =
        item.querySelector(".research-feed-workspace-tag")?.textContent?.trim() || "qmux";
      const time = item.querySelector(".research-feed-time")?.textContent?.trim() || "just now";

      const article = document.createElement("article");
      article.className = "research-pinned-card";
      article.dataset.mockPinnedCard = id;

      const main = document.createElement("span");
      main.className = "research-pinned-card-main";
      main.dataset.mockResearchOpen = id;
      main.dataset.mockResearchTitle = title;
      main.dataset.mockResearchThread = thread;

      const qSpan = document.createElement("span");
      qSpan.className = "research-pinned-card-question";
      qSpan.textContent = question;

      const pSpan = document.createElement("span");
      pSpan.className = "research-pinned-card-preview";
      pSpan.textContent = preview;

      const meta = document.createElement("span");
      meta.className = "research-pinned-card-meta";
      const ws = document.createElement("span");
      ws.className = "research-pinned-card-workspace";
      ws.textContent = workspace;
      const tm = document.createElement("span");
      tm.className = "research-pinned-card-time";
      tm.textContent = time;
      meta.append(ws, tm);

      main.append(qSpan, pSpan, meta);

      const unpin = document.createElement("span");
      unpin.className = "icon-button research-pinned-card-unpin";
      unpin.dataset.mockResearchPin = id;
      unpin.innerHTML = PIN_ICON_12;

      article.append(main, unpin);
      wirePinnedCard(article);
      return article;
    }

    function syncCountsAndVisibility() {
      const items = allFeedItems();
      const activeItems = items.filter((item) => item.dataset.mockResearchArchived !== "true");
      const pinnedItems = activeItems.filter((item) => item.dataset.mockResearchPinned === "true");
      const unreadItems = activeItems.filter((item) => item.dataset.mockResearchUnread === "true");
      const docItems = activeItems.filter((item) => item.dataset.mockResearchKind === "document");
      const archivedItems = items.filter((item) => item.dataset.mockResearchArchived === "true");

      /** @type {Record<string, number>} */
      const counts = {
        all: activeItems.length,
        pinned: pinnedItems.length,
        unread: unreadItems.length,
        documents: docItems.length,
        archived: archivedItems.length,
      };
      for (const [key, value] of Object.entries(counts)) {
        const badge = feed.querySelector(`[data-mock-filter-count="${key}"]`);
        if (badge) {
          badge.textContent = String(value);
        }
      }

      const needle = searchQuery.trim().toLowerCase();
      const showPinnedDock =
        pinnedItems.length > 0 &&
        activeFilter !== "pinned" &&
        activeFilter !== "archived" &&
        needle === "";

      if (pinnedDock instanceof HTMLElement) {
        pinnedDock.hidden = !showPinnedDock;
      }
      if (feedColumn instanceof HTMLElement) {
        feedColumn.classList.toggle("has-pinned-rail", showPinnedDock);
      }

      let visibleCount = 0;
      for (const item of items) {
        const isArchived = item.dataset.mockResearchArchived === "true";
        const isPinned = item.dataset.mockResearchPinned === "true";
        const isUnread = item.dataset.mockResearchUnread === "true";
        const isDoc = item.dataset.mockResearchKind === "document";

        let matchesFilter = false;
        if (activeFilter === "archived") {
          matchesFilter = isArchived;
        } else if (activeFilter === "pinned") {
          matchesFilter = !isArchived && isPinned;
        } else if (activeFilter === "unread") {
          matchesFilter = !isArchived && isUnread;
        } else if (activeFilter === "documents") {
          matchesFilter = !isArchived && isDoc;
        } else {
          matchesFilter = !isArchived;
        }

        const haystack = item.dataset.mockResearchSearchText ?? "";
        const matchesSearch = needle === "" || haystack.includes(needle);
        const visible = matchesFilter && matchesSearch;
        item.hidden = !visible;
        if (visible) {
          visibleCount += 1;
        }
      }

      for (const group of feed.querySelectorAll("[data-mock-day-group]")) {
        if (!(group instanceof HTMLElement)) {
          continue;
        }
        const hasVisible = [...group.querySelectorAll("[data-mock-research-item]")].some(
          (item) => item instanceof HTMLElement && !item.hidden,
        );
        group.hidden = !hasVisible;
      }

      if (emptyState instanceof HTMLElement) {
        emptyState.hidden = visibleCount > 0;
      }
    }

    /** @param {string} id */
    function togglePin(id) {
      const item = findFeedItem(id);
      if (!item || item.dataset.mockResearchArchived === "true") {
        return;
      }
      const nextPinned = item.dataset.mockResearchPinned !== "true";
      item.dataset.mockResearchPinned = String(nextPinned);

      const itemPinBtn = [...item.querySelectorAll("[data-mock-research-pin]")].find(
        (node) => node instanceof HTMLElement && node.dataset.mockResearchPin === id,
      );
      if (itemPinBtn instanceof HTMLElement) {
        itemPinBtn.classList.toggle("is-pinned", nextPinned);
        itemPinBtn.setAttribute("aria-pressed", String(nextPinned));
        itemPinBtn.setAttribute("aria-label", nextPinned ? "Unpin question" : "Pin question");
        itemPinBtn.setAttribute("title", nextPinned ? "Unpin question" : "Pin question");
      }

      const menuNode = [...mockup.querySelectorAll("[data-mock-research-menu]")].find(
        (node) => node instanceof HTMLElement && node.dataset.mockResearchMenu === id,
      );
      const menuPinBtn = menuNode?.querySelector("[data-mock-research-pin]");
      const menuLabel = menuPinBtn?.querySelector("span");
      if (menuLabel) {
        menuLabel.textContent = nextPinned ? "Unpin" : "Pin to top";
      }

      if (pinnedGrid instanceof HTMLElement) {
        const existingCard = [...pinnedGrid.querySelectorAll("[data-mock-pinned-card]")].find(
          (node) => node instanceof HTMLElement && node.dataset.mockPinnedCard === id,
        );
        if (nextPinned && !existingCard) {
          pinnedGrid.prepend(buildPinnedCardFor(item));
        } else if (!nextPinned && existingCard) {
          existingCard.remove();
        }
      }

      syncDocPinButton();
      syncCountsAndVisibility();
      const title = item.dataset.mockResearchTitle || id;
      announce(nextPinned ? `Pinned ${title}.` : `Unpinned ${title}.`);
    }

    // Wire initial pinned rail cards.
    if (pinnedGrid instanceof HTMLElement) {
      for (const card of [...pinnedGrid.querySelectorAll("[data-mock-pinned-card]")]) {
        if (card instanceof HTMLElement) {
          wirePinnedCard(card);
        }
      }
    }

    // Wire feed items & their inline pin buttons.
    /** @param {HTMLElement} item */
    function wireFeedItem(item) {
      const id = item.dataset.mockResearchItem ?? "";
      if (!id) {
        return;
      }
      item.tabIndex = 0;
      const pinNode = item.querySelector("[data-mock-research-pin]");
      const pinBtn = promote(pinNode, "button");
      if (pinBtn) {
        const pinned = item.dataset.mockResearchPinned === "true";
        pinBtn.setAttribute("aria-pressed", String(pinned));
        pinBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          togglePin(id);
        });
      }
      item.addEventListener("click", (event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest("[data-mock-research-pin], [data-mock-research-menu-trigger]")
        ) {
          return;
        }
        navigateTo(id);
      });
      item.addEventListener("keydown", (event) => {
        if (event.target !== item) {
          return;
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          navigateTo(id);
        }
      });
    }

    for (const item of allFeedItems()) {
      wireFeedItem(item);
    }

    /** @param {string} filterId */
    function setFilter(filterId) {
      activeFilter = filterId;
      for (const candidate of filterButtons) {
        const active = candidate.dataset.mockResearchFilter === filterId;
        candidate.classList.toggle("is-active", active);
        candidate.setAttribute("aria-selected", String(active));
      }
      syncCountsAndVisibility();
    }

    // Wire filter pills + Activity sibling button.
    /** @type {HTMLElement[]} */
    const filterButtons = [];
    for (const node of [...feed.querySelectorAll("[data-mock-research-filter]")]) {
      const filterId = node instanceof HTMLElement ? node.dataset.mockResearchFilter ?? "" : "";
      const btn = promote(node, "button");
      if (!btn || !filterId) {
        continue;
      }
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(filterId === activeFilter));
      btn.addEventListener("click", () => {
        setFilter(filterId);
        announce(`Showing ${filterId} research items.`);
      });
      filterButtons.push(btn);
    }

    const activityTrigger = promote(
      feed.querySelector('[data-mock-research-open="journal"]'),
      "button",
    );
    activityTrigger?.addEventListener("click", () => navigateTo("journal"));

    // Wire any "Open agents" quick links inside Recent Activity (JournalView).
    for (const node of [...reader.querySelectorAll("[data-mock-research-open]")]) {
      const targetId = node instanceof HTMLElement ? node.dataset.mockResearchOpen ?? "" : "";
      const btn = promote(node, "button");
      if (btn && targetId) {
        btn.addEventListener("click", () => navigateTo(targetId));
      }
    }

    // Wire titlebar filter search input.
    const searchSlot = mockup.querySelector("[data-mock-research-search-slot]");
    const searchKbd = searchWrap?.querySelector(".app-titlebar-search-kbd");
    /** @type {HTMLInputElement | null} */
    let searchInput = null;
    if (searchSlot instanceof HTMLElement && searchWrap instanceof HTMLElement) {
      const input = document.createElement("input");
      input.type = "search";
      input.className = "app-titlebar-search-input";
      input.placeholder = searchSlot.textContent?.trim() || "Filter questions…";
      input.setAttribute("aria-label", "Filter agents questions");
      searchSlot.replaceWith(input);
      searchInput = input;

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "app-titlebar-search-clear";
      clearBtn.setAttribute("aria-label", "Clear filter");
      clearBtn.innerHTML = X_ICON;
      clearBtn.hidden = true;
      searchWrap.append(clearBtn);

      function syncSearchChrome() {
        const hasQuery = input.value.length > 0;
        clearBtn.hidden = !hasQuery;
        if (searchKbd instanceof HTMLElement) {
          searchKbd.hidden = hasQuery;
        }
      }

      input.addEventListener("input", () => {
        searchQuery = input.value;
        syncSearchChrome();
        syncCountsAndVisibility();
      });

      input.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (input.value) {
            input.value = "";
            searchQuery = "";
            syncSearchChrome();
            syncCountsAndVisibility();
          } else {
            input.blur();
          }
        }
      });

      clearBtn.addEventListener("click", () => {
        input.value = "";
        searchQuery = "";
        syncSearchChrome();
        syncCountsAndVisibility();
        input.focus();
      });
    }

    // Pressing "/" while focused inside the Agents feed focuses the search box.
    mockup.addEventListener("keydown", (event) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        !shell.classList.contains("is-research-mode") ||
        activeView !== "feed" ||
        !(searchInput instanceof HTMLInputElement)
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      searchInput.focus();
    });

    // Wire inline feed composer so visitors can submit a question live.
    const composerField = feed.querySelector("[data-mock-feed-composer-input]");
    const composerSubmit = promote(feed.querySelector("[data-mock-feed-composer-submit]"), "button");
    if (composerField instanceof HTMLElement) {
      const textarea = document.createElement("textarea");
      textarea.className = composerField.className;
      textarea.rows = 2;
      textarea.placeholder =
        composerField.textContent?.trim() || "What would you like to investigate?";
      textarea.setAttribute("aria-label", "Ask a research question (demo)");
      composerField.replaceWith(textarea);

      function submitQuestion() {
        const text = textarea.value.trim();
        if (!text) {
          textarea.focus();
          return;
        }
        if (activeFilter !== "all") {
          setFilter("all");
        }
        createdCount += 1;
        const id = `mock-question-${createdCount}`;
        const preview =
          "Synthesizing sources across the workspace — click to inspect the live answer thread.";
        const article = document.createElement("article");
        article.className = "research-feed-item";
        article.dataset.mockResearchItem = id;
        article.dataset.mockResearchOpen = id;
        article.dataset.mockResearchTitle = text;
        article.dataset.mockResearchThread = "";
        article.dataset.mockResearchKind = "run";
        article.dataset.mockResearchPinned = "false";
        article.dataset.mockResearchUnread = "false";
        article.dataset.mockResearchArchived = "false";
        article.dataset.mockResearchSearchText = `${text} ${preview} claude opus qmux`.toLowerCase();

        article.innerHTML =
          '<div class="research-feed-item-top">' +
          '<div class="research-feed-item-meta">' +
          '<span class="research-feed-model"><span>Claude Opus</span></span>' +
          '<span class="research-feed-workspace-tag">qmux</span>' +
          '<span class="research-feed-time">just now</span>' +
          "</div>" +
          '<div class="research-feed-item-actions">' +
          `<span class="icon-button research-feed-action-btn" data-mock-research-pin="${id}" title="Pin question" aria-label="Pin question">${PIN_ICON_13}</span>` +
          "</div>" +
          "</div>" +
          '<div class="research-feed-question-row"><h2 class="research-feed-question"></h2></div>' +
          `<p class="research-feed-preview">${preview}</p>` +
          '<div class="research-feed-item-footer"><div class="research-feed-stats"></div><span class="research-feed-read-cue">Read answer →</span></div>';

        const heading = article.querySelector(".research-feed-question");
        if (heading) {
          heading.textContent = text;
        }

        // Add matching mock document view so opening the newly created question works too!
        const docView = document.createElement("article");
        docView.className = "research-document-scroll";
        docView.dataset.mockResearchDoc = id;
        docView.hidden = true;
        docView.innerHTML =
          '<div class="research-document-content">' +
          '<div class="research-thread-segment is-selected">' +
          '<div class="research-prompt"><div class="turn-markdown"><p></p></div></div>' +
          '<div class="research-response-grid">' +
          '<section class="research-response" aria-label="Agents response">' +
          '<div class="research-response-content-root"><div class="research-response-item role-assistant"><div class="research-response-message"><div class="turn-markdown">' +
          `<p>${preview}</p>` +
          "</div></div></div></div>" +
          '<footer class="research-answer-meta"><span>Claude Opus</span><span>just now</span></footer>' +
          "</section>" +
          '<aside class="research-followups" aria-label="Follow-ups"></aside>' +
          "</div></div></div>";
        const promptP = docView.querySelector(".research-prompt p");
        if (promptP) {
          promptP.textContent = text;
        }
        reader.append(docView);
        views.push(docView);

        const todayList = feed.querySelector('[data-mock-day-group="Today"] .research-feed-list');
        if (todayList) {
          todayList.prepend(article);
        }
        wireFeedItem(article);
        textarea.value = "";
        syncCountsAndVisibility();
        announce(`Started research question: ${text}`);
      }

      composerSubmit?.addEventListener("click", submitQuestion);
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          submitQuestion();
        }
      });
    }

    syncHistoryButtons();
    syncDocPinButton();
    syncTitlebarSlots();
    syncCountsAndVisibility();

    return { togglePin };
  }

  // ---------------------------------------------------------------- journal

  const ELLIPSIS_ICON =
    '<svg class="lucide" xmlns="http://www.w3.org/2000/svg" width="13" height="13" ' +
    'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>' +
    '<circle cx="5" cy="12" r="1"/></svg>';

  const JOURNAL_MENU_GAP = 4;

  /**
   * The Journal's feed. The composer adds entries for real, an entry's menu
   * deletes one, and the undo bar puts it back — the removal is the only menu
   * item anywhere in this file that does work, because the bar it raises is
   * the thing worth showing. Nothing is hydrated here, so a pasted URL lands
   * as a link card; the embedded tweets are the ones the fixture shipped.
   */
  function createJournal() {
    const feedNode = mockup.querySelector(".journal-feed");
    const fieldNode = mockup.querySelector("[data-mock-journal-input]");
    const undoNode = mockup.querySelector("[data-mock-journal-undo]");
    if (
      !(feedNode instanceof HTMLElement) ||
      !(fieldNode instanceof HTMLElement) ||
      !(undoNode instanceof HTMLElement)
    ) {
      return null;
    }
    const feed = feedNode;
    const undoBar = undoNode;
    const undoLabel = undoBar.querySelector("[data-mock-journal-undo-label]");

    // One menu per entry kind, captured before anything can be deleted, so a
    // card added later carries exactly the items the app gives that kind.
    /** @type {Map<string, HTMLElement>} */
    const menuTemplates = new Map();
    for (const entry of [...mockup.querySelectorAll("[data-mock-journal-entry]")]) {
      const id = entry instanceof HTMLElement ? entry.dataset.mockJournalEntry ?? "" : "";
      const menu = id ? mockup.querySelector(`[data-mock-journal-menu="${id}"]`) : null;
      const kind = entry.classList.contains("is-note")
        ? "note"
        : entry.classList.contains("is-link")
          ? "link"
          : "tweet";
      if (menu instanceof HTMLElement && !menuTemplates.has(kind)) {
        menuTemplates.set(kind, /** @type {HTMLElement} */ (menu.cloneNode(true)));
      }
    }

    /** @type {HTMLElement | null} */
    let openMenu = null;
    /** @type {HTMLElement | null} */
    let openTrigger = null;
    /** @type {HTMLElement | null} */
    let openEntry = null;
    /** @type {{ node: HTMLElement, next: Element | null } | null} */
    let removed = null;
    let addedCount = 0;

    /** @param {boolean} refocus */
    function closeMenu(refocus) {
      openEntry?.classList.remove("has-open-menu");
      if (openMenu) {
        openMenu.hidden = true;
      }
      if (openTrigger) {
        openTrigger.setAttribute("aria-expanded", "false");
        if (refocus) {
          openTrigger.focus();
        }
      }
      openMenu = null;
      openTrigger = null;
      openEntry = null;
    }

    /** @param {HTMLElement} entry */
    function menuFor(entry) {
      const id = entry.dataset.mockJournalEntry ?? "";
      const menu = id ? mockup.querySelector(`[data-mock-journal-menu="${id}"]`) : null;
      return menu instanceof HTMLElement ? menu : null;
    }

    /**
     * @param {HTMLElement} entry
     * @param {number} x
     * @param {number} y
     * @param {HTMLElement | null} trigger
     */
    function openMenuAt(entry, x, y, trigger) {
      const menu = menuFor(entry);
      if (!menu) {
        return;
      }
      closeMenu(false);
      placeContextMenu(menu, x, y);
      entry.classList.add("has-open-menu");
      trigger?.setAttribute("aria-expanded", "true");
      openMenu = menu;
      openTrigger = trigger;
      openEntry = entry;
    }

    /** @param {HTMLElement} entry */
    function deleteEntry(entry) {
      const note = entry.classList.contains("is-note");
      removed = { node: entry, next: entry.nextElementSibling };
      entry.remove();
      if (undoLabel) {
        undoLabel.textContent = `${note ? "Note" : "Entry"} removed`;
      }
      undoBar.hidden = false;
      announce(`${note ? "Note" : "Entry"} removed. Undo is available.`);
    }

    function undoRemove() {
      if (!removed) {
        return;
      }
      if (removed.next && removed.next.parentElement === feed) {
        feed.insertBefore(removed.node, removed.next);
      } else {
        feed.append(removed.node);
      }
      removed = null;
      undoBar.hidden = true;
      announce("Entry restored.");
    }

    function dismissUndo() {
      removed = null;
      undoBar.hidden = true;
    }

    /** @param {HTMLElement} menu */
    function wireMenu(menu) {
      menu.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const item = target.closest("[data-mock-context-item]");
        if (!(item instanceof HTMLElement)) {
          return;
        }
        // Only the removal acts; opening, copying, and refetching are the
        // app's business, not a marketing page's.
        const entry = openEntry;
        const remove = item.hasAttribute("data-mock-journal-delete");
        closeMenu(!remove);
        if (remove && entry) {
          deleteEntry(entry);
        }
      });
      menu.addEventListener("contextmenu", (event) => event.preventDefault());
    }

    /** @param {HTMLElement} entry */
    function wireEntry(entry) {
      const existing = entry.querySelector(".journal-entry-menu-trigger");
      // A server-rendered entry ships its trigger as a span; one added at
      // runtime has none yet and gets the same control built here.
      let menuTrigger = promote(existing, "button");
      if (!menuTrigger) {
        const created = document.createElement("button");
        created.type = "button";
        created.className = "control-button journal-entry-menu-trigger";
        created.innerHTML = ELLIPSIS_ICON;
        entry.append(created);
        menuTrigger = created;
      }
      menuTrigger.setAttribute("aria-haspopup", "menu");
      menuTrigger.setAttribute("aria-expanded", "false");
      menuTrigger.setAttribute("aria-label", "Entry actions");
      menuTrigger.setAttribute("title", "Entry actions");
      menuTrigger.addEventListener("click", () => {
        if (openEntry === entry) {
          closeMenu(true);
          return;
        }
        const menu = menuFor(entry);
        if (!menu) {
          return;
        }
        // Unhide before measuring: the menu is right-aligned on its trigger,
        // which needs its width.
        menu.hidden = false;
        const origin = mockup.getBoundingClientRect();
        const rect = menuTrigger.getBoundingClientRect();
        openMenuAt(
          entry,
          rect.right - origin.left - menu.offsetWidth,
          rect.bottom - origin.top + JOURNAL_MENU_GAP,
          menuTrigger,
        );
      });
      entry.addEventListener("contextmenu", (event) => {
        if (!(event instanceof MouseEvent) || !menuFor(entry)) {
          return;
        }
        // Right-clicking a link or the quote card keeps the entry menu too:
        // the browser's own has nothing useful to offer inside the replica.
        event.preventDefault();
        const at = pointerInMockup(event);
        openMenuAt(entry, at.x, at.y, null);
      });
    }

    const textarea = document.createElement("textarea");
    textarea.className = fieldNode.className;
    textarea.rows = 2;
    textarea.placeholder = fieldNode.textContent || "";
    textarea.setAttribute("aria-label", "New journal entry (demo)");
    fieldNode.replaceWith(textarea);

    function submit() {
      const text = textarea.value.trim();
      if (!text) {
        textarea.focus();
        return;
      }
      const link = /^https?:\/\/\S+$/i.test(text);
      const kind = link ? "link" : "note";
      addedCount += 1;
      const id = `mock-journal-${addedCount}`;
      const entry = document.createElement("article");
      entry.className = `journal-entry is-${kind}`;
      entry.dataset.mockJournalEntry = id;
      const body = document.createElement(link ? "span" : "p");
      body.className = link ? "journal-link-url" : "journal-note-text";
      body.textContent = text;
      entry.append(body);
      const unit = document.createElement("div");
      unit.className = "recent-activity-unit";
      const meta = document.createElement("div");
      meta.className = "activity-metadata";
      const summary = document.createElement("span");
      summary.className = "activity-metadata-summary";
      summary.textContent = link ? "You saved Link" : "You saved Note";
      const when = document.createElement("time");
      when.textContent = "just now";
      meta.append(summary, when);
      unit.append(meta, entry);
      const template = menuTemplates.get(kind);
      if (template) {
        const menu = /** @type {HTMLElement} */ (template.cloneNode(true));
        menu.dataset.mockJournalMenu = id;
        menu.hidden = true;
        mockup.append(menu);
        wireMenu(menu);
      }
      // Newest first, under the current day label and ahead of the older query.
      const recent = feed.querySelector("[data-mock-recent-activity]");
      if (recent) {
        feed.insertBefore(unit, recent);
      } else {
        feed.prepend(unit);
      }
      wireEntry(entry);
      textarea.value = "";
      textarea.focus();
      announce(link ? "Link added to the journal." : "Note added to the journal.");
    }

    textarea.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey) {
        return;
      }
      event.preventDefault();
      submit();
    });

    for (const entry of [...mockup.querySelectorAll("[data-mock-journal-entry]")]) {
      if (entry instanceof HTMLElement) {
        wireEntry(entry);
      }
    }
    for (const menu of [...mockup.querySelectorAll("[data-mock-journal-menu]")]) {
      if (menu instanceof HTMLElement) {
        wireMenu(menu);
      }
    }

    const restore = promote(undoBar.querySelector("[data-mock-journal-undo-restore]"), "button");
    if (restore) {
      restore.setAttribute("aria-label", "Undo the removal");
      restore.addEventListener("click", undoRemove);
    }
    const dismiss = promote(undoBar.querySelector("[data-mock-journal-undo-dismiss]"), "button");
    if (dismiss) {
      dismiss.setAttribute("aria-label", "Dismiss undo");
      dismiss.setAttribute("title", "Dismiss");
      dismiss.addEventListener("click", dismissUndo);
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && openMenu) {
        closeMenu(openTrigger !== null);
        return;
      }
      // The keycaps the menu displays are live while it is open, exactly as
      // they behave on an item's click: D removes the entry, the rest dismiss.
      if (openMenu && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const item = keycapItem(openMenu, event.key);
        if (item) {
          event.preventDefault();
          const entry = openEntry;
          const remove = item.hasAttribute("data-mock-journal-delete");
          closeMenu(!remove && openTrigger !== null);
          if (remove && entry) {
            deleteEntry(entry);
          }
          return;
        }
      }
      // The app restores the last removal on the platform's undo chord, and
      // only while its bar is up.
      if (
        removed &&
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "z"
      ) {
        event.preventDefault();
        undoRemove();
      }
    });
    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (
        openMenu &&
        target instanceof Element &&
        !openMenu.contains(target) &&
        !(openTrigger && openTrigger.contains(target))
      ) {
        closeMenu(false);
      }
    });

    return {};
  }

  // --------------------------------------------------------- research-menus

  /**
   * The Agents Feed item menus (`…` trigger + right-click on feed cards).
   * Pin/Unpin updates the live pinned rail; A and D keycaps and remaining items
   * dismiss cleanly.
   * @param {{ togglePin: (id: string) => void } | null} researchApi
   */
  function createResearchMenus(researchApi) {
    const feedNode = mockup.querySelector("[data-mock-research-feed]");
    const menus = [...mockup.querySelectorAll("[data-mock-research-menu]")];
    if (!(feedNode instanceof HTMLElement) || menus.length === 0) {
      return null;
    }
    const feed = feedNode;

    /** @type {HTMLElement | null} */
    let openMenu = null;
    /** @type {HTMLElement | null} */
    let openTrigger = null;
    /** @type {Element | null} */
    let openRow = null;

    /** @param {boolean} refocus */
    function close(refocus) {
      openRow?.classList.remove("has-open-menu");
      if (openMenu) {
        openMenu.hidden = true;
      }
      if (openTrigger) {
        openTrigger.setAttribute("aria-expanded", "false");
        if (refocus) {
          openTrigger.focus();
        }
      }
      openMenu = null;
      openTrigger = null;
      openRow = null;
    }

    /** @param {Element} row */
    function menuFor(row) {
      const id = row instanceof HTMLElement ? row.dataset.mockResearchItem ?? "" : "";
      if (!id) {
        return null;
      }
      const menu = menus.find(
        (candidate) => candidate instanceof HTMLElement && candidate.dataset.mockResearchMenu === id,
      );
      return menu instanceof HTMLElement ? menu : null;
    }

    /**
     * @param {Element} row
     * @param {number} x
     * @param {number} y
     * @param {HTMLElement | null} trigger
     */
    function open(row, x, y, trigger) {
      const menu = menuFor(row);
      if (!menu) {
        return;
      }
      close(false);
      placeContextMenu(menu, x, y);
      row.classList.add("has-open-menu");
      trigger?.setAttribute("aria-expanded", "true");
      openMenu = menu;
      openTrigger = trigger;
      openRow = row;
    }

    feed.addEventListener("contextmenu", (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !(event instanceof MouseEvent)) {
        return;
      }
      const row = target.closest("[data-mock-research-item]");
      if (!row || !menuFor(row)) {
        return;
      }
      event.preventDefault();
      const at = pointerInMockup(event);
      open(row, at.x, at.y, null);
    });

    for (const node of [...feed.querySelectorAll("[data-mock-research-menu-trigger]")]) {
      const row = node.closest("[data-mock-research-item]");
      const trigger = promote(node, "button");
      if (!trigger || !row || !menuFor(row)) {
        continue;
      }
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", "false");
      trigger.setAttribute("aria-label", "More options");
      trigger.setAttribute("title", "More options");
      trigger.addEventListener("click", (event) => {
        event.stopPropagation();
        if (openRow === row) {
          close(true);
          return;
        }
        const menu = menuFor(row);
        if (!menu) {
          return;
        }
        menu.hidden = false;
        const origin = mockup.getBoundingClientRect();
        const rect = trigger.getBoundingClientRect();
        open(row, rect.right - origin.left - menu.offsetWidth, rect.bottom - origin.top + 2, trigger);
      });
    }

    for (const menu of menus) {
      menu.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const item = target.closest("[data-mock-context-item]");
        if (!(item instanceof HTMLElement)) {
          return;
        }
        const pinId = item.dataset.mockResearchPin;
        close(true);
        if (pinId && researchApi) {
          researchApi.togglePin(pinId);
        }
      });
      menu.addEventListener("contextmenu", (event) => event.preventDefault());
    }

    document.addEventListener("keydown", (event) => {
      if (!openMenu) {
        return;
      }
      if (event.key === "Escape") {
        close(openTrigger !== null);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && keycapItem(openMenu, event.key)) {
        event.preventDefault();
        close(openTrigger !== null);
      }
    });
    document.addEventListener("pointerdown", (event) => {
      const target = event.target;
      if (
        openMenu &&
        target instanceof Element &&
        !openMenu.contains(target) &&
        !(openTrigger && openTrigger.contains(target))
      ) {
        close(false);
      }
    });

    feed.addEventListener("scroll", () => close(false), { passive: true });

    return {};
  }

  function createAppearance() {
    const node = mockup.querySelector('[data-mock-action="toggle-appearance"]');
    const button = promote(node, "button");
    if (!button) {
      return null;
    }
    function sync() {
      const light = mockup.dataset.appearance === "light";
      button?.setAttribute("aria-pressed", String(light));
      button?.setAttribute("aria-label", light ? "Switch to dark mode" : "Switch to light mode");
      button?.setAttribute("title", light ? "Dark mode" : "Light mode");
    }
    sync();
    button.addEventListener("click", () => {
      const nextLight = mockup.dataset.appearance !== "light";
      if (nextLight) {
        mockup.dataset.appearance = "light";
      } else {
        delete mockup.dataset.appearance;
      }
      sync();
      announce(nextLight ? "Switched to light appearance." : "Switched to dark appearance.");
    });
    return {};
  }

  // ------------------------------------------------------------- bootstrap

  function createDisclosures() {
    const nodes = [...mockup.querySelectorAll("[data-mock-disclosure]")];
    let index = 0;
    for (const node of nodes) {
      const container = node.closest(".tagged-user-instruction");
      const bodyNode = container?.querySelector("[data-mock-disclosure-body]");
      const button = promote(node, "button");
      if (!button || !container || !(bodyNode instanceof HTMLElement)) continue;
      const body = bodyNode;
      index += 1;
      const replicaIndex = [...document.querySelectorAll(".app-mockup")].indexOf(mockup);
      body.id = `mock-disclosure-${replicaIndex}-${index}`;
      button.setAttribute("aria-controls", body.id);
      const label = button.textContent?.trim() ?? "Instructions";
      /** @param {boolean} expanded */
      function setExpanded(expanded) {
        body.hidden = !expanded;
        container?.classList.toggle("is-collapsed", !expanded);
        container?.classList.toggle("is-expanded", expanded);
        button?.setAttribute("aria-expanded", String(expanded));
        button?.setAttribute("title", `${expanded ? "Collapse" : "Show"} ${label}`);
      }
      setExpanded(false);
      button.addEventListener("click", () => setExpanded(body.hidden));
      button.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !body.hidden) {
          event.stopPropagation();
          setExpanded(false);
        }
      });
    }
    return nodes.length ? {} : null;
  }

  const replay = features.has("replay") ? createReplay() : null;
  const groups = features.has("groups") ? createGroups() : null;
  const sessions = features.has("sessions") ? createSessions(replay) : null;
  const queue = features.has("queue") ? createQueue() : null;
  const panes = features.has("panes") ? createPanes() : null;
  const panels = features.has("panels") ? createPanels() : null;
  const images = features.has("images") ? createImageLightbox() : null;
  const disclosures = features.has("disclosures") ? createDisclosures() : null;
  const menus = features.has("menus") ? createMenus() : null;
  const sidebarMenus = features.has("sidebar-menus") ? createSidebarMenus() : null;
  const research = features.has("research") ? createResearch() : null;
  const journal = features.has("journal") ? createJournal() : null;
  const researchMenus = features.has("research-menus") ? createResearchMenus(research) : null;
  const appearance = createAppearance();
  if (replayBoot) {
    replay?.prepare();
  }
  if (
    !replay &&
    !queue &&
    !groups &&
    !sessions &&
    !panes &&
    !panels &&
    !images &&
    !disclosures &&
    !menus &&
    !sidebarMenus &&
    !research &&
    !journal &&
    !researchMenus &&
    !appearance
  ) {
    return;
  }

  // The replica has real controls now, so it stops being one labelled image.
  mockup.classList.add("is-interactive");
  mockup.removeAttribute("role");
  mockup.removeAttribute("aria-label");
  mockup.removeAttribute("aria-labelledby");
  hideFromAssistiveTech([
    ".mock-traffic-lights",
    // The mode toggle is decoration until the research feature turns it into a
    // real tablist; hiding the container would then take its tabs with it.
    ...(research ? [] : [".sidebar-mode-toggle"]),
    // The sidebar header's buttons are promoted to real controls (hide-sidebar
    // by panes), so the subtree as a whole must stay exposed; promote() strips
    // aria-hidden from each swap.
    ".sidebar-actions",
    ".mock-terminal-screen",
    ...(menus ? [] : [".turn-pane-session-control"]),
  ]);

  if (replay?.isWorking()) {
    // Autoplay is a courtesy, not the mechanism: it waits until the window is
    // actually on screen, runs once, and never starts when the reader has asked
    // for less motion.
    if (!reducedMotion.matches && typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting || document.hidden) {
              continue;
            }
            observer.disconnect();
            void replay.play();
          }
        },
        { threshold: 0.35 },
      );
      observer.observe(mockup);
    }
  }
}

(() => {
  const mockups = /** @type {HTMLElement[]} */ (
    [...document.querySelectorAll(".app-mockup")].filter(
      (node) => node instanceof HTMLElement,
    )
  );
  if (mockups.length === 0) {
    return;
  }

  // A drag that finishes in the gap above the mockup can include the grid's
  // block-boundary whitespace. Keep copying the hero description literal.
  const introCopy = document.querySelector(".intro-copy > p:first-child");
  if (introCopy instanceof HTMLElement) {
    document.addEventListener("copy", (event) => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !event.clipboardData) {
        return;
      }
      const selectedText = selection.toString();
      const trimmedText = selectedText.trimEnd();
      if (trimmedText !== introCopy.innerText.trim() || trimmedText === selectedText) {
        return;
      }
      event.clipboardData.setData("text/plain", trimmedText);
      event.preventDefault();
    });
  }

  // Replay staging is selected globally before paint, but every replica must
  // transfer those hints into its own runtime state before the document-level
  // class is removed.
  const replayBoot = document.documentElement.classList.contains("mock-replay-boot");
  for (const mockup of mockups) {
    enhanceQmuxMockup(mockup, replayBoot);
  }
  if (replayBoot) {
    document.documentElement.classList.remove("mock-replay-boot");
  }
})();
