import {
  type FirstMessageTitleConfig,
  normalizedMessagePreview,
  type PendingFirstMessageTitle,
  type TitleGenerationTestState,
  firstMessageTitleSource,
  firstMessageTitleConfig,
  firstMessageTitleProviderLabel,
  tabTitleProviderLabel,
  foundationModelsUnavailableReason,
  generateFirstMessageTitle,
  createPendingFirstMessageTitle,
} from "./generation";
import { unknownErrorMessage } from "../../lib/errors";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SetStateAction, RefObject, Dispatch } from "react";
import { defaultPaneTitle, firstUserTurnText } from "../../lib/appHelpers";
import { sanitizeTerminalTitle, usesShellFirstMessageTitle } from "../../lib/terminalTitle";
import type { AppSettings } from "../../lib/settings";
import { renamePane } from "../../lib/api";
import type { AgentInfo, PaneInfo, RuntimeConfig, Turn } from "../../types";

// Trailing debounce for committing native terminal title changes into React
// state (see handleTerminalTitleChange).
const TERMINAL_TITLE_COMMIT_DEBOUNCE_MS = 200;
const FIRST_MESSAGE_TITLE_LOOKAHEAD_LIMIT = 5;
const TITLE_GENERATION_TEST_MESSAGE =
  "Review the launch plan, identify the highest-risk blockers, and suggest next steps.";

type PaneTitlesOptions = {
  panesRef: RefObject<PaneInfo[]>;
  agentsRef: RefObject<AgentInfo[]>;
  config: RuntimeConfig | null;
  configRef: RefObject<RuntimeConfig | null>;
  setPanesPreservingRecoveredDismissals: (update: SetStateAction<PaneInfo[]>) => void;
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  settingsRef: RefObject<AppSettings>;
  researchAgentIdsRef: RefObject<Set<string>>;
  showAppToast: (message: string, tone?: "normal" | "warning") => void;
};

export function usePaneTitles({
  panesRef, agentsRef, config, configRef, setPanesPreservingRecoveredDismissals, settings,
  setSettings, settingsRef, researchAgentIdsRef, showAppToast,
}: PaneTitlesOptions) {
  const pendingFirstTitleByAgentRef = useRef<Map<string, PendingFirstMessageTitle>>(new Map());
  const titleRegenerationSeqByPaneRef = useRef<Record<string, number>>({});

  const titleGenerationTestSeqRef = useRef(0);

  // Live OSC events override the recovery snapshot, including with explicit
  // null when a title sanitizes empty. Missing keys fall back to the pane's
  // persisted lastOscTitle.
  const [terminalTitleByPane, setTerminalTitleByPane] = useState<
    Record<string, string | null>
  >({});

  const [manuallyTitledPaneIds, setManuallyTitledPaneIds] = useState<Set<string>>(
    () => new Set(),
  );
  const manuallyTitledPaneIdsRef = useRef(manuallyTitledPaneIds);
  manuallyTitledPaneIdsRef.current = manuallyTitledPaneIds;
  const [regeneratingTitlePaneIds, setRegeneratingTitlePaneIds] = useState<Set<string>>(
    () => new Set(),
  );
  const regeneratingTitlePaneIdsRef = useRef(regeneratingTitlePaneIds);
  regeneratingTitlePaneIdsRef.current = regeneratingTitlePaneIds;

  const [titleGenerationTest, setTitleGenerationTest] =
    useState<TitleGenerationTestState | null>(null);

  // Committed per pane on a trailing debounce rather than per event: programs
  // that stream progress into the terminal title (OSC 0/2 spinners, build
  // percentages) emit a distinct title many times a second, and committing each
  // one re-rendered the whole app and rebuilt the tray-menu snapshot per change
  // — a busy terminal made typing lag everywhere else. A tab label lagging its
  // terminal by a couple hundred milliseconds is imperceptible.
  const terminalTitleTimersRef = useRef(new Map<string, number>());
  const pendingTerminalTitlesRef = useRef(new Map<string, string | null>());
  const handleTerminalTitleChange = useCallback((paneId: string, rawTitle: string) => {
    const adapterId = agentsRef.current.find((agent) => agent.paneId === paneId)?.adapter;
    pendingTerminalTitlesRef.current.set(paneId, sanitizeTerminalTitle(rawTitle, adapterId));
    if (terminalTitleTimersRef.current.has(paneId)) {
      return;
    }
    const timer = window.setTimeout(() => {
      terminalTitleTimersRef.current.delete(paneId);
      const pending = pendingTerminalTitlesRef.current.get(paneId);
      pendingTerminalTitlesRef.current.delete(paneId);
      if (pending === undefined) {
        return;
      }
      setTerminalTitleByPane((current) => {
        if (current[paneId] === pending) {
          return current;
        }
        return { ...current, [paneId]: pending };
      });
    }, TERMINAL_TITLE_COMMIT_DEBOUNCE_MS);
    terminalTitleTimersRef.current.set(paneId, timer);
  }, []);

  function paneUsesDefaultTitle(pane: PaneInfo, agent: AgentInfo | undefined): boolean {
    if (manuallyTitledPaneIdsRef.current.has(pane.id)) {
      return false;
    }
    const defaultTitle = defaultPaneTitle(pane, agent, configRef.current);
    return defaultTitle !== null && pane.title === defaultTitle;
  }

  function paneHasUserSetTitle(pane: PaneInfo, agent: AgentInfo | undefined): boolean {
    if (manuallyTitledPaneIdsRef.current.has(pane.id)) {
      return true;
    }
    const defaultTitle = defaultPaneTitle(pane, agent, configRef.current);
    return defaultTitle !== null && pane.title !== defaultTitle;
  }

  function paneStillBelongsToAgent(
    pane: PaneInfo,
    agent: AgentInfo | undefined,
    expectedAgentId: string | undefined,
  ): boolean {
    return !expectedAgentId || agent?.id === expectedAgentId || pane.agentId === expectedAgentId;
  }

  function displayPaneTitle(pane: PaneInfo, agent: AgentInfo | undefined): string {
    const terminalTitle = Object.prototype.hasOwnProperty.call(terminalTitleByPane, pane.id)
      ? terminalTitleByPane[pane.id]
      : pane.lastOscTitle;
    const normalizedTerminalTitle = terminalTitle
      ? sanitizeTerminalTitle(terminalTitle, agent?.adapter)
      : null;
    return normalizedTerminalTitle && paneUsesDefaultTitle(pane, agent)
      ? normalizedTerminalTitle
      : pane.title;
  }


  function setPaneTitleRegenerationBusy(paneId: string, busy: boolean) {
    const next = new Set(regeneratingTitlePaneIdsRef.current);
    if (busy) {
      next.add(paneId);
    } else {
      next.delete(paneId);
    }
    if (next.size === regeneratingTitlePaneIdsRef.current.size) {
      return;
    }
    regeneratingTitlePaneIdsRef.current = next;
    setRegeneratingTitlePaneIds(next);
  }

  // When Apple Foundation Models report they're unavailable (Apple Intelligence
  // off, model not ready, ineligible device), turn off automatic tab titles so
  // the failure doesn't recur on every message, and return a friendly notice for
  // the caller to surface. Returns null for any other provider or error, leaving
  // the caller to report it as usual.
  function noteFoundationTitleUnavailable(
    titleConfig: FirstMessageTitleConfig,
    message: string,
  ): string | null {
    if (titleConfig.provider !== "appleFoundationModels") {
      return null;
    }
    const reason = foundationModelsUnavailableReason(message);
    if (!reason) {
      return null;
    }
    setSettings((current) =>
      current.tabTitleProvider === "appleFoundationModels"
        ? { ...current, tabTitleProvider: "disabled" }
        : current,
    );
    return `Apple Foundation Models can't generate tab titles — ${reason}. Automatic tab titles are now off; re-enable them in Settings.`;
  }

  async function testFirstMessageTitleGeneration() {
    const settingsSnapshot = settingsRef.current;
    const titleConfig = firstMessageTitleConfig(settingsSnapshot, configRef.current);
    const providerLabel = titleConfig
      ? firstMessageTitleProviderLabel(titleConfig)
      : tabTitleProviderLabel(settingsSnapshot.tabTitleProvider);
    const requestSeq = titleGenerationTestSeqRef.current + 1;
    titleGenerationTestSeqRef.current = requestSeq;

    if (!titleConfig) {
      const message =
        settingsSnapshot.tabTitleProvider === "openRouter"
          ? "Add an OpenRouter key and model before testing."
          : settingsSnapshot.tabTitleProvider === "appleFoundationModels"
            ? "Apple Foundation Models are not available in this build."
            : "Choose a title generation provider before testing.";
      setTitleGenerationTest({ status: "error", providerLabel, message });
      return;
    }

    const sourceMessage = firstMessageTitleSource(TITLE_GENERATION_TEST_MESSAGE);
    if (!sourceMessage) {
      setTitleGenerationTest({
        status: "error",
        providerLabel,
        message: "Test message could not be prepared.",
      });
      return;
    }

    setTitleGenerationTest({ status: "running", providerLabel });
    try {
      const title = await generateFirstMessageTitle(sourceMessage, titleConfig);
      if (!title) {
        throw new Error(`${providerLabel} returned no title.`);
      }
      if (titleGenerationTestSeqRef.current !== requestSeq) {
        return;
      }
      setTitleGenerationTest({ status: "success", providerLabel, title });
      showAppToast(`${providerLabel} title test: ${title}`);
    } catch (err) {
      if (titleGenerationTestSeqRef.current !== requestSeq) {
        return;
      }
      const message = unknownErrorMessage(err);
      const friendly = noteFoundationTitleUnavailable(titleConfig, message);
      setTitleGenerationTest({
        status: "error",
        providerLabel,
        message: friendly ?? message,
      });
      showAppToast(
        friendly ?? `${providerLabel} title test failed: ${message}`,
        "warning",
      );
    }
  }

  async function applyFirstMessageTitle(
    paneId: string,
    sourceMessage: string,
    titleConfig: FirstMessageTitleConfig,
    fallbackPane?: PaneInfo,
    expectedAgentId?: string,
  ) {
    if (!sourceMessage) {
      return;
    }

    const pane =
      panesRef.current.find((candidate) => candidate.id === paneId) ?? fallbackPane;
    const paneAgent = pane
      ? agentsRef.current.find((agent) => agent.paneId === pane.id)
      : undefined;
    if (pane && !paneStillBelongsToAgent(pane, paneAgent, expectedAgentId)) {
      return;
    }
    if (pane && paneHasUserSetTitle(pane, paneAgent)) {
      return;
    }

    let title: string | null;
    try {
      title = await generateFirstMessageTitle(sourceMessage, titleConfig);
    } catch (err) {
      const message = unknownErrorMessage(err);
      const friendly = noteFoundationTitleUnavailable(titleConfig, message);
      showAppToast(
        friendly ?? `${firstMessageTitleProviderLabel(titleConfig)} title error: ${message}`,
        "warning",
      );
      return;
    }
    if (!title) {
      return;
    }

    const currentPane =
      panesRef.current.find((candidate) => candidate.id === paneId) ?? fallbackPane;
    const currentPaneAgent = currentPane
      ? agentsRef.current.find((agent) => agent.paneId === currentPane.id)
      : undefined;
    if (
      currentPane &&
      !paneStillBelongsToAgent(currentPane, currentPaneAgent, expectedAgentId)
    ) {
      return;
    }
    if (!currentPane || paneHasUserSetTitle(currentPane, currentPaneAgent)) {
      return;
    }

    try {
      const updated = await renamePane(paneId, title);
      setManuallyTitledPaneIds((current) => {
        const next = new Set(current);
        next.add(paneId);
        return next;
      });
      setPanesPreservingRecoveredDismissals((current) =>
        current.map((pane) => (pane.id === paneId ? { ...pane, title: updated.title } : pane)),
      );
    } catch (err) {
      showAppToast(
        `Couldn't set terminal title: ${err instanceof Error ? err.message : String(err)}`,
        "warning",
      );
    }
  }

  async function regeneratePaneTitleFromUserMessage(
    paneId: string,
    rawMessage: string,
    expectedAgentId?: string,
  ) {
    if (regeneratingTitlePaneIdsRef.current.has(paneId)) {
      return;
    }

    const titleConfig = firstMessageTitleConfig(settingsRef.current, configRef.current);
    if (!titleConfig) {
      showAppToast("Title generation is disabled or unavailable.", "warning");
      return;
    }

    const sourceMessage = firstMessageTitleSource(rawMessage);
    if (!sourceMessage) {
      showAppToast("No title text remains after removing instruction blocks.", "warning");
      return;
    }

    const requestSeq = (titleRegenerationSeqByPaneRef.current[paneId] ?? 0) + 1;
    titleRegenerationSeqByPaneRef.current[paneId] = requestSeq;
    setPaneTitleRegenerationBusy(paneId, true);

    try {
      const title = await generateFirstMessageTitle(sourceMessage, titleConfig);
      if (titleRegenerationSeqByPaneRef.current[paneId] !== requestSeq) {
        return;
      }
      if (!title) {
        showAppToast(`${firstMessageTitleProviderLabel(titleConfig)} returned no title.`, "warning");
        return;
      }

      const pane = panesRef.current.find((candidate) => candidate.id === paneId);
      const paneAgent = pane
        ? agentsRef.current.find((agent) => agent.paneId === pane.id)
        : undefined;
      if (!pane || !paneStillBelongsToAgent(pane, paneAgent, expectedAgentId)) {
        return;
      }

      const updated = await renamePane(paneId, title);
      if (titleRegenerationSeqByPaneRef.current[paneId] !== requestSeq) {
        return;
      }
      setManuallyTitledPaneIds((current) => {
        const next = new Set(current);
        next.add(paneId);
        return next;
      });
      setPanesPreservingRecoveredDismissals((current) =>
        current.map((candidate) =>
          candidate.id === paneId ? { ...candidate, title: updated.title } : candidate,
        ),
      );
      showAppToast(`Renamed tab: ${updated.title}`);
    } catch (err) {
      const message = unknownErrorMessage(err);
      const friendly = noteFoundationTitleUnavailable(titleConfig, message);
      showAppToast(
        friendly ?? `${firstMessageTitleProviderLabel(titleConfig)} title error: ${message}`,
        "warning",
      );
    } finally {
      if (titleRegenerationSeqByPaneRef.current[paneId] === requestSeq) {
        setPaneTitleRegenerationBusy(paneId, false);
      }
    }
  }

  function applyPendingFirstMessageTitle(
    agentId: string,
    rawMessage: string,
    source: { turnId?: string } = {},
  ) {
    const pending = pendingFirstTitleByAgentRef.current.get(agentId);
    if (!pending) {
      return;
    }
    if (source.turnId) {
      if (pending.seenTurnIds.has(source.turnId)) {
        return;
      }
      pending.seenTurnIds.add(source.turnId);
    }

    const messagePreview = normalizedMessagePreview(rawMessage);
    if (!messagePreview) {
      return;
    }
    pending.checkedMessages += 1;
    const sourceMessage = firstMessageTitleSource(rawMessage, pending.skillCommand);
    if (!sourceMessage) {
      if (pending.checkedMessages >= FIRST_MESSAGE_TITLE_LOOKAHEAD_LIMIT) {
        pendingFirstTitleByAgentRef.current.delete(agentId);
      }
      return;
    }
    const titleConfig = firstMessageTitleConfig(settingsRef.current, configRef.current);
    if (titleConfig) {
      pendingFirstTitleByAgentRef.current.delete(agentId);
      void applyFirstMessageTitle(pending.paneId, sourceMessage, titleConfig, undefined, agentId);
      return;
    }
    pendingFirstTitleByAgentRef.current.delete(agentId);
  }

  function registerShellFirstMessageTitle(
    agent: AgentInfo,
    paneId: string | null,
    source: string | null,
  ) {
    if (source !== "shell" || !usesShellFirstMessageTitle(agent.adapter)) {
      return;
    }
    const resolvedPaneId = paneId ?? agent.paneId ?? null;
    if (!resolvedPaneId || pendingFirstTitleByAgentRef.current.has(agent.id)) {
      return;
    }

    const pane = panesRef.current.find((candidate) => candidate.id === resolvedPaneId);
    if (pane && paneHasUserSetTitle(pane, agent)) {
      return;
    }

    pendingFirstTitleByAgentRef.current.set(
      agent.id,
      createPendingFirstMessageTitle(resolvedPaneId),
    );
  }

  function handleAgentSpawned(agent: AgentInfo, paneId: string | null, source: string | null) {
    // Recorded synchronously in the event batch, so the run's first turn
    // events — flushed in the same coalesce window as agent.spawned — already
    // see the id when deciding whether to skip thread-graph refreshes.
    if (source === "research") {
      researchAgentIdsRef.current.add(agent.id);
    }
    registerShellFirstMessageTitle(agent, paneId, source);
  }

  function handleAgentPromptSubmitted(agentId: string, prompt: string) {
    applyPendingFirstMessageTitle(agentId, prompt);
  }

  function applyPendingTitlesFromTurns(turns: ReadonlyMap<string, Turn[]>) {
    const pendingAgentIds = Array.from(pendingFirstTitleByAgentRef.current.keys());
    if (pendingAgentIds.length === 0) {
      return;
    }

    for (const agentId of pendingAgentIds) {
      for (const turn of turns.get(agentId) ?? []) {
        if (!pendingFirstTitleByAgentRef.current.has(agentId)) {
          break;
        }
        if (turn.agentId !== agentId) {
          continue;
        }
        const text = firstUserTurnText(turn);
        if (text) {
          applyPendingFirstMessageTitle(agentId, text, { turnId: turn.id });
        }
      }
    }
  }

  useEffect(() => {
    titleGenerationTestSeqRef.current += 1;
    setTitleGenerationTest(null);
  }, [
    settings.tabTitleProvider,
    settings.openRouterKey,
    settings.openRouterModel,
    config?.tabTitleGeneration.appleFoundationModelsAvailable,
  ]);


  function startFirstMessageTitle(agentId: string, paneId: string, prompt: string) {
    pendingFirstTitleByAgentRef.current.set(agentId, createPendingFirstMessageTitle(paneId));
    applyPendingFirstMessageTitle(agentId, prompt);
  }

  function prunePaneTitles(ids: ReadonlySet<string>) {
    setTerminalTitleByPane((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([paneId]) => ids.has(paneId)),
      );
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
    setManuallyTitledPaneIds((current) => {
      const next = new Set([...current].filter((paneId) => ids.has(paneId)));
      return next.size === current.size ? current : next;
    });
    setRegeneratingTitlePaneIds((current) => {
      const next = new Set([...current].filter((paneId) => ids.has(paneId)));
      if (next.size === current.size) {
        return current;
      }
      regeneratingTitlePaneIdsRef.current = next;
      return next;
    });
    for (const [agentId, pending] of pendingFirstTitleByAgentRef.current) {
      if (!ids.has(pending.paneId)) {
        pendingFirstTitleByAgentRef.current.delete(agentId);
      }
    }
    for (const paneId of Object.keys(titleRegenerationSeqByPaneRef.current)) {
      if (!ids.has(paneId)) {
        delete titleRegenerationSeqByPaneRef.current[paneId];
      }
    }
  }

  function prunePendingTitles(ids: ReadonlySet<string>) {
    for (const agentId of pendingFirstTitleByAgentRef.current.keys()) {
      if (!ids.has(agentId)) {
        pendingFirstTitleByAgentRef.current.delete(agentId);
      }
    }
  }

  return {
    terminalTitleByPane, manuallyTitledPaneIds, setManuallyTitledPaneIds,
    regeneratingTitlePaneIds, titleGenerationTest, handleTerminalTitleChange,
    paneHasUserSetTitle, displayPaneTitle, testFirstMessageTitleGeneration,
    regeneratePaneTitleFromUserMessage, applyPendingFirstMessageTitle, handleAgentSpawned,
    handleAgentPromptSubmitted, startFirstMessageTitle, prunePaneTitles, prunePendingTitles,
    applyPendingTitlesFromTurns,
  };
}
