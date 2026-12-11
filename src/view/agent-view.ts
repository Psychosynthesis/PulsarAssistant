import * as fs from "fs";
import * as path from "path";
import { CompositeDisposable, Disposable, TextEditor } from "atom";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AgentSession,
  AgentEvent,
  isStartupCancellation,
} from "../session/agent-session";
import {
  AgentsConfig,
  LaunchTarget,
  CursorLaunchTarget,
  OpenaiLaunchTarget,
  groupAgents,
  isLaunchedAgentStale,
  launchTargetsEqual,
  resolveAgent,
  toLaunchTarget,
} from "../agent-config";
import {

  fetchOpenAiModels,
} from "../openai-client";
import { fetchCursorModels } from "../cursorClient";
import type { ModelInfo } from "./model-info";
import {
  readAgentsConfig,
  readProjectPolicy,
  setActiveAgentId,
  setAgentApiFormat,
  setAgentIncludeReasoning,
  setAgentReasoningEffort,
  setAgentWebSearch,
  setProjectAutoPinThreshold,
  setProjectIncludeUsage,
  setProjectMaxTurnRequests,
  setProjectBuildCommand,
  setProjectTestCommand,
  setProjectToolCallDelay,
  setProjectToolOutputCompactInterval,
} from "./config-store";
import {
  ConfigSelector,
  SelectConfigOption,
  configLockKey,
} from "./config-selector";
import { ModelSelector } from "./model-selector";
import { ContextProgressBar } from "./context-progress-bar";
import { BalanceIndicator } from "./components/balance-indicator";
import {
  fetchProviderBalance,
  supportsProviderBalance,
} from "../provider-balance";
import { renderMarkdownHtml } from "./markdown";
import { ComposerStatusBar } from "./components/composer-status-bar";
import { PlanBarView } from "./components/plan-bar-view";
import { ToolCallManager, ToolUpdate } from "./components/tool-call-view";
import { toDisplayPath, toProjectRelativePath } from "../paths";
import { PermissionManager } from "./components/permission-view";
import {
  TestCommandModal,
  BuildCommandModal,
} from "./components/test-command-modal";
import { AutoPinThresholdModal } from "./components/auto-pin-threshold-modal";
import { ProxyModal } from "./components/proxy-modal";
import { SessionListView } from "./components/session-list-view";
import { SlashComposer } from "./components/slash-composer";
import { createProxyFetch } from "../proxy-fetch";
import { PinnedFilesView } from "./components/pinned-files-view";
import { ChatPlaceholderView } from "./components/chat-placeholder";
import {
  AgentSettingsView,
} from "./components/agent-settings-view";
import {
  PromptAttachmentsView,
  type MaterializedContext,
} from "./components/prompt-attachments-view";
import {
  isOpenableFile as checkOpenableFile,
  openLocation as openFileLocation,
  samePath,
} from "./file-navigation";
import { resolveChatPlaceholderKind } from "./empty-state-content";
import {
  describeProjectSessions,
  parseSessionTimestamp,
  type ProjectSessionEntry,
} from "../session/project-sessions";
import type { AgentStatusReporter } from "./status-indicator";
import {
  estimateSessionTokens,
  estimateTokens,
  estimateToolsTokens,
  resolveContextWindow,
} from "../token-estimate";
import {
  toolsForPolicy,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
} from "../builtin/tools";
import {
  buildErrorElement,
  createElement,
  elementFromHtml,
  errorMessage,
} from "./utils";
import {
  CONFIG_SELECTORS,
} from "./templates/agent-view";

/**
 * Architecture note - View Refactoring:
 * Extracted modules in src/view/components/:
 * - ComposerStatusBar: real-time thoughts, tool status, compaction notifications
 * - PlanBarView: agent task plan checklist, progress and completed snapshots
 * - ToolCallManager: collapsible tool executions, diffs, line counts
 * - PermissionManager: permission dialogs, allow/reject, auth picker
 * - SessionListView: sessions button, sessions panel, session rows
 * - ChatPlaceholderView: empty chat window hints and first-run agent setup help
 * - PromptAttachmentsView: context menu, chips and materialization of prompt
 *   attachments (current file / selection)
 * - file-navigation.ts: samePath / readFileFromDisk / isOpenableFile / openLocation
 *
 * TODO (Future Phase 2):
 * - Extract InfoPanel / Details into src/view/components/info-panel-view.ts
 * - Extract FollowAgentController into src/view/follow-agent.ts
 * - Split buildUI() into per-area builders (panel-chrome.ts)
 */

export type AgentStatus =
  | "idle"
  | "connecting"
  | "ready"
  | "working"
  | "reconnecting"
  | "awaiting"
  | "warning"
  | "error";

// Discriminated union for the model-selector state. Using a single field
// prevents the impossible combinations that the previous three booleans/arrays
// allowed (e.g. "loading" and "ready" at the same time).
type ModelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; models: ModelInfo[] }
  | { status: "warning" };

function newMessageId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `msg_${Date.now().toString(36)}_${rand}`;
}

function flattenInfoRows(
  value: unknown,
  prefix = "",
): Array<{ key: string; value: string }> {
  if (value == null) return [];
  if (typeof value !== "object") {
    return [{ key: prefix, value: String(value) }];
  }
  const rows: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v != null && typeof v === "object" && !Array.isArray(v)) {
      rows.push(...flattenInfoRows(v, nextKey));
    } else {
      rows.push({
        key: nextKey,
        value: typeof v === "string" ? v : JSON.stringify(v),
      });
    }
  }
  return rows;
}

export class PulsarAssistantView {
  element!: HTMLElement;
  private agentPicker!: HTMLButtonElement;
  private agentMenu!: HTMLElement;
  private agentMenuOpen = false;
  private readonly agentMenuId = `pulsar-assistant-agent-menu-${Math.random().toString(36).slice(2, 9)}`;
  private slashComposer!: SlashComposer;
  private liveStatusEl!: HTMLElement;
  private restartButton!: HTMLButtonElement;
  private infoButton!: HTMLButtonElement;
  private runtimeStatusEl!: HTMLElement;
  private infoPanel!: HTMLElement;
  private infoPanelOpen = false;
  private modelSelectorWrap!: HTMLElement;
  private modelSelector!: ModelSelector;
  private contextProgressBar!: ContextProgressBar;
  private balanceIndicator!: BalanceIndicator;
  private balanceFetchController: AbortController | null = null;
  private balanceFetchGeneration = 0;
  private sessionListView!: SessionListView;
  private chatPlaceholder!: ChatPlaceholderView;
  private settingsView!: AgentSettingsView;
  private compactButton!: HTMLButtonElement;
  private newSessionButton!: HTMLButtonElement;
  private clearTrashButton!: HTMLButtonElement;
  private projectSessions: ProjectSessionEntry[] = [];
  private sessionsRequestId = 0;
  private sessionsLoaded = false;
  private sessionConversationCache = new Map<string, HTMLElement>();
  private sessionLiveState = new Map<string, string | null>();
  private conversationWrapper!: HTMLElement;
  private conversation!: HTMLElement;
  private loadingOverlay!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private autoApproveButton!: HTMLButtonElement;
  private autoApprovePermissions = false;
  private followButton!: HTMLButtonElement;
  private followAgent = false;
  private followTargetPath: string | null = null;
  private followTargetLine: number | null = null;
  private followFlashTimer: ReturnType<typeof setTimeout> | null = null;
  private followMarker: any = null;
  private followTimer: ReturnType<typeof setTimeout> | null = null;
  private followPending: { path: string; line?: number | null } | null = null;
  private followGeneration = 0;
  private attachments!: PromptAttachmentsView;

  private configSelectorsContainer!: HTMLElement;
  private configSelectors: ConfigSelector[] = [];
  private settingConfig = new Set<string>();
  private scrollToBottomButton!: HTMLButtonElement;
  private stickToBottom = true;
  private userEchoSkipCount = 0;

  // Extracted component managers
  private statusBar!: ComposerStatusBar;
  private planBarView!: PlanBarView;
  private toolCallManager!: ToolCallManager;
  private permissionManager!: PermissionManager;
  private pinnedFilesPanel!: PinnedFilesView;
  private includeReasoningCheckbox!: HTMLInputElement;
  private requestReasoningCheckbox!: HTMLInputElement;
  private includeUsageCheckbox!: HTMLInputElement;
  private lastApiUsage: { sessionId: string; inputTokens: number } | null = null;

  private streamRole: string | null = null;
  private streamMessageId: acp.MessageId | null = null;
  private streamBody: HTMLElement | null = null;
  private streamRawText = "";
  private streamRenderHandle: number | null = null;
  private currentTurnThought = "";
  private messageRawMarkdown = new WeakMap<HTMLElement, string>();

  private subscriptions = new CompositeDisposable();
  private eventSubscription!: Disposable;
  private conversationTooltips = new CompositeDisposable();

  private agentsConfig: AgentsConfig;
  private selectedAgentId: string | null = null;
  private selectedModelId: string | null = null;
  // `modelState` is the single source of truth for the model selector.
  private modelState: ModelState = { status: "idle" };
  private modelFetchController: AbortController | null = null;
  private modelFetchGeneration = 0;
  private activeTarget: LaunchTarget | null = null;

  // Legacy shims: these getters only exist so existing readers don't have to
  // switch on `modelState` directly. TODO: migrate callers to the union and
  // remove the getters.
  private get modelList(): ModelInfo[] | null {
    return this.modelState.status === "ready" ? this.modelState.models : null;
  }

  private get modelsLoading(): boolean {
    return this.modelState.status === "loading";
  }

  private get modelWarning(): boolean {
    return this.modelState.status === "warning";
  }

  private resetModelState(): void {
    this.modelState = { status: "idle" };
    this.modelFetchController?.abort();
    this.modelFetchController = null;
    this.modelFetchGeneration++;
  }

  private refreshControls(): void {
    this.renderAgentPicker();
    this.renderModelSelector();
    this.settingsView.refresh();
    this.refreshRequestReasoning();
    this.refreshIncludeUsage();
    this.updateInputControls();
  }

  private refreshRequestReasoning(): void {
    const target = this.activeTarget;
    const openai = target?.kind === "openai" ? target : null;
    this.requestReasoningCheckbox.disabled = !openai;
    this.requestReasoningCheckbox.checked = openai
      ? openai.includeReasoning !== false
      : true;
  }

  private refreshIncludeUsage(): void {
    const target = this.activeTarget;
    const isOpenai = target?.kind === "openai";
    this.includeUsageCheckbox.disabled = !isOpenai;
    if (!isOpenai) {
      this.includeUsageCheckbox.checked = false;
      return;
    }
    const policy = readProjectPolicy(this.projectRoot);
    this.includeUsageCheckbox.checked = policy.includeUsage ?? true;
  }

  private generatingIndicator: HTMLElement | null = null;
  private lifecycleStatus = "";
  private storedAgentInfo: acp.Implementation | null = null;
  private storedCapabilities: acp.AgentCapabilities | null = null;
  private currentTokens: string | null = null;
  private preparingPrompt = false;
  private agentExited = false;
  private isShown = false;

  constructor(
    readonly projectRoot: string,
    private readonly statusReporter?: AgentStatusReporter,
    initial?: { selectedAgentId?: string; selectedModelId?: string },
    public session: AgentSession = new AgentSession(projectRoot),
  ) {
    this.agentsConfig = readAgentsConfig();
    this.selectedAgentId =
      initial?.selectedAgentId ?? this.agentsConfig.activeAgentId ?? null;
    this.selectedModelId = initial?.selectedModelId ?? null;

    this.statusBar = new ComposerStatusBar();

    this.planBarView = new PlanBarView({
      appendSnapshotToConversation: (card) => this.conversation.appendChild(card),
      scrollToBottom: () => this.scrollToBottom(),
    });

    const self = this;
    this.toolCallManager = new ToolCallManager({
      openLocation: (p, l) => self.openLocation(p, l),
      displayPath: (p) => toDisplayPath(self.projectRoot, p),
      scheduleFollow: (p, l) => self.scheduleFollow(p, l),
      get followAgent() {
        return self.followAgent;
      },
      addTooltipDisposable: (d) => self.conversationTooltips.add(d),
      onBeforeNewToolCall: () => self.endStreamingBlocks(),
      scrollToBottom: () => self.scrollToBottom(),
      onDeleteToolCall: (toolCallId) =>
        void self.handleDeleteItem("tool_call", toolCallId),
      pinFile: (p) => self.pinFile(p),
      isPinned: (p) => {
        try {
          return self.session
            .getPinnedFiles()
            .includes(toProjectRelativePath(self.projectRoot, p));
        } catch {
          return false;
        }
      },
    });

    this.permissionManager = new PermissionManager({
      openLocation: (p, l) => self.openLocation(p, l),
      displayPath: (p) => toDisplayPath(self.projectRoot, p),
      renderToolContent: (item) => self.toolCallManager.renderToolContent(item),
      makeButton: (label, onClick) => self.makeButton(label, onClick),
      addTooltipDisposable: (d) => self.conversationTooltips.add(d),
      scrollToBottom: () => self.scrollToBottom(),
      onPermissionAwaiting: () => {
        self.setGeneratingState("awaiting");
        self.setAgentStatus("awaiting");
      },
      onPermissionResolved: () => {
        if (self.session.running) {
          self.setGeneratingState("working");
          self.setAgentStatus("working");
        }
      },
    });

    this.buildUI();
    this.eventSubscription = this.session.onEvent((event) =>
      this.handleEvent(event),
    );
    this.subscriptions.add(this.eventSubscription);

    this.subscriptions.add(
      atom.workspace.onDidStopChangingActivePaneItem(() => {
        this.attachments.refresh();
      }),
    );

    this.subscriptions.add(
      atom.config.onDidChange("pulsar-assistant.agents", () =>
        this.handleAgentsConfigChange(),
      ),
      atom.config.onDidChange("pulsar-assistant.activeAgent", () =>
        this.handleAgentsConfigChange(),
      ),
      atom.config.onDidChange("pulsar-assistant.modelContextWindows", () => {
        this.updateContextProgress();
        this.updateInputControls();
      }),
      atom.config.onDidChange("pulsar-assistant.projects", () => {
        this.refreshIncludeUsage();
        this.updateContextProgress();
      }),
    );

    const onTraffic = (e: Event) => {
      const custom = e as CustomEvent<{
        projectRoot: string;
        sessionId?: string;
        requestBytes: number;
        responseBytes: number;
        inputTokens?: number;
        outputTokens?: number;
      }>;
      if (!custom.detail || custom.detail.projectRoot !== this.projectRoot) {
        return;
      }
      if (
        typeof custom.detail.inputTokens === "number" &&
        custom.detail.sessionId &&
        custom.detail.sessionId === this.session.sessionId
      ) {
        this.lastApiUsage = {
          sessionId: custom.detail.sessionId,
          inputTokens: custom.detail.inputTokens,
        };
        this.updateContextProgress();
      }
      this.updateLiveStatusTraffic();
    };
    document.addEventListener("pulsar-assistant:api-traffic", onTraffic);
    this.subscriptions.add({
      dispose: () => {
        document.removeEventListener(
          "pulsar-assistant:api-traffic",
          onTraffic,
        );
      },
    });

    const onBuiltinSessionNew = (e: Event) => {
      const custom = e as CustomEvent<{
        projectRoot: string;
        sessionId: string;
      }>;
      if (!custom.detail || custom.detail.projectRoot !== this.projectRoot) {
        return;
      }
      this.updateContextProgress();
      this.updateInputControls();
    };
    document.addEventListener(
      "pulsar-assistant:builtin-session-new",
      onBuiltinSessionNew,
    );
    this.subscriptions.add({
      dispose: () => {
        document.removeEventListener(
          "pulsar-assistant:builtin-session-new",
          onBuiltinSessionNew,
        );
      },
    });

    this.renderAgentPicker();
    this.renderModelSelector();
    this.renderConfigSelectors();
    this.renderLiveRow();
    this.settingsView.refresh();

    this.ensureStarted();
  }

  getElement(): HTMLElement {
    return this.element;
  }

  focusComposer(): void {
    this.input.focus();
  }

  getTitle(): string {
    const base = path.basename(this.projectRoot) || this.projectRoot;
    return `Assistant \u2014 ${base}`;
  }

  getURI(): string {
    return `pulsar-assistant://project/${encodeURIComponent(this.projectRoot)}`;
  }

  getProjectRoot(): string {
    return this.projectRoot;
  }

  getDefaultLocation(): "right" {
    return "right";
  }

  getAllowedLocations(): Array<"left" | "right" | "bottom"> {
    return ["left", "right", "bottom"];
  }

  getIconName(): string {
    return "comment-discussion";
  }

  private get activeAgentName(): string | null {
    return this.activeTarget?.name ?? null;
  }

  private handleAgentsConfigChange(): void {
    const previousTarget = this.activeTarget;
    this.agentsConfig = readAgentsConfig();
    this.selectedAgentId = this.agentsConfig.activeAgentId ?? null;
    this.renderAgentPicker();
    const liveTarget = this.session.launchedAgent;
    if (liveTarget) {
      if (!isLaunchedAgentStale(this.agentsConfig, liveTarget.id)) {
        const agent = this.agentsConfig.agents[liveTarget.id];
        if (agent) {
          try {
            this.activeTarget = toLaunchTarget(
              liveTarget.id,
              agent,
              liveTarget.kind === "openai" || liveTarget.kind === "cursor"
                ? liveTarget.model
                : undefined,
            );
          } catch {
            this.activeTarget = liveTarget;
          }
        }
      }
    } else {
      const resolved = resolveAgent(
        this.agentsConfig,
        this.agentsConfig.activeAgentId,
      );
      this.activeTarget = resolved.agent
        ? toLaunchTarget(resolved.id!, resolved.agent)
        : null;
    }
    if (
      this.activeTarget?.kind === "openai" ||
      this.activeTarget?.kind === "cursor"
    ) {
      this.selectedModelId = this.activeTarget.model;
      if (
        !previousTarget ||
        (previousTarget.kind !== "openai" && previousTarget.kind !== "cursor") ||
        previousTarget.id !== this.activeTarget.id ||
        previousTarget.baseUrl !== this.activeTarget.baseUrl ||
        previousTarget.apiKey !== this.activeTarget.apiKey
      ) {
        void this.fetchModelsForTarget(this.activeTarget);
      }
    } else {
      this.selectedModelId = null;
      this.resetModelState();
    }
    this.renderModelSelector();
    this.settingsView.refresh();
    this.refreshRequestReasoning();
    this.refreshIncludeUsage();
    this.updateContextProgress();
    this.updateInputControls();
    void this.refreshBalance();
    if (this.infoPanelOpen) this.renderInfoPanel();
    this.renderLiveRow();
    if (this.isShown && !this.session.sessionId && !this.session.running) {
      this.ensureStarted();
    }
  }

  private updateContextProgress(): void {
    const isOpenai = this.activeTarget?.kind === "openai";
    this.contextProgressBar.setVisible(isOpenai);
    if (!isOpenai) return;
    const pendingText = this.input ? this.input.value : "";
    const currentModel = this.currentModelId() || "gpt-4o";
    const customWindows = atom.config.get(
      "pulsar-assistant.modelContextWindows",
    ) as Record<string, number> | undefined;
    const modelInfo = this.modelList?.find((m) => m.id === currentModel);
    const max = resolveContextWindow(
      currentModel,
      customWindows,
      modelInfo?.contextLength
        ? { context_length: modelInfo.contextLength }
        : undefined,
    );

    const sessionId = this.session.sessionId;
    if (
      this.lastApiUsage &&
      sessionId &&
      this.lastApiUsage.sessionId === sessionId
    ) {
      const draftTokens =
        pendingText.trim().length > 0 ? 4 + estimateTokens(pendingText) : 0;
      this.contextProgressBar.update(
        this.lastApiUsage.inputTokens + draftTokens,
        max,
        "api",
      );
      return;
    }

    const messages = this.session.getSessionMessages();
    const policy = readProjectPolicy(this.projectRoot);
    const tools = toolsForPolicy(policy);
    if (this.activeTarget?.kind === "openai") {
      const target = this.activeTarget;
      let isDeepSeek = false;
      try {
        isDeepSeek = new URL(target.baseUrl).hostname === "api.deepseek.com";
      } catch {
        // ignore
      }
      const useLocalSearch =
        target.webSearch === "local" ||
        (target.webSearch === "auto" &&
          target.apiFormat !== "responses" &&
          isDeepSeek);
      if (useLocalSearch) {
        tools.push(WEB_SEARCH_TOOL, WEB_FETCH_TOOL);
      }
    }
    const used = estimateSessionTokens(messages, pendingText, {
      pinnedTokens: this.session.getPinnedTokensEstimate(),
      toolTokens: estimateToolsTokens(tools),
    });
    this.contextProgressBar.update(used, max, "estimated");
  }

  private currentModelId(): string | null {
    if (this.selectedModelId) return this.selectedModelId;
    const target = this.activeTarget;
    if (target && (target.kind === "openai" || target.kind === "cursor")) {
      return target.model;
    }
    return null;
  }

  private syncSessionModel(model: string | null | undefined): void {
    const target = this.activeTarget;
    if (target && (target.kind === "openai" || target.kind === "cursor")) {
      const nextModel = model ?? target.model;
      this.selectedModelId = nextModel;
      this.activeTarget = { ...target, model: nextModel };
    }
    this.renderModelSelector();
  }

  private currentModelDescription(): string | null {
    const modelId = this.currentModelId();
    if (!modelId || !this.modelList) return null;
    const found = this.modelList.find((m) => m.id === modelId);
    return found?.description ?? null;
  }

  private modelSelectorDisabled(): boolean {
    return (
      !this.activeTarget ||
      (this.activeTarget.kind !== "openai" && this.activeTarget.kind !== "cursor") ||
      this.modelsLoading ||
      (this.activeTarget.kind === "cursor" && !this.session.canSetModel()) ||
      this.session.switching ||
      this.session.running
    );
  }

  private modelSelectorDisabledReason(): string | null {
    if (
      this.activeTarget?.kind === "cursor" &&
      this.session.sessionId &&
      !this.session.canSetModel()
    ) {
      return "Cursor model is fixed for this session.\nCreate a new session to use another model.";
    }
    return null;
  }

  private renderModelSelector(): void {
    const target = this.activeTarget;
    if (!target || (target.kind !== "openai" && target.kind !== "cursor")) {
      this.modelSelectorWrap.style.display = "none";
      this.modelSelector.render(null, null, false);
      return;
    }
    this.modelSelectorWrap.style.display = "";
    this.modelSelector.render(
      this.selectedModelId || target.model,
      this.modelList,
      this.modelsLoading,
    );
  }

  private selectModel(id: string): void {
    if (this.modelSelectorDisabled()) return;
    const target = this.activeTarget;
    if (!target || (target.kind !== "openai" && target.kind !== "cursor")) return;
    if (target.model === id) return;
    const agent = this.agentsConfig.agents[target.id];
    if (!agent) return;
    let next: LaunchTarget;
    try {
      next = toLaunchTarget(target.id, agent, id);
    } catch (error) {
      this.appendError(errorMessage(error));
      return;
    }
    this.selectedModelId = id;
    this.activeTarget = next;
    this.session.setModel(id);
    this.renderModelSelector();
    this.updateContextProgress();
      this.updateInputControls();
    if (this.infoPanelOpen) this.renderInfoPanel();
    if (this.conversation.childElementCount > 0) {
      this.appendNote(`Model switched to ${id}`);
    }
  }

  private async fetchModelsForTarget(
    target: OpenaiLaunchTarget | CursorLaunchTarget,
  ): Promise<void> {
    this.modelFetchController?.abort();
    const controller = new AbortController();
    this.modelFetchController = controller;
    const generation = ++this.modelFetchGeneration;
    this.modelState = { status: "loading" };
    this.clearModelsErrors();
    this.renderModelSelector();
    try {
      const models = await this.requestModels(target, controller.signal);
      if (generation !== this.modelFetchGeneration || controller.signal.aborted) {
        return;
      }
      this.modelState = { status: "ready", models };
      this.renderModelSelector();
      this.updateContextProgress();
      this.updateInputControls();
      if (this.infoPanelOpen) this.renderInfoPanel();
    } catch (error) {
      if (generation !== this.modelFetchGeneration || controller.signal.aborted) {
        return;
      }
      this.modelState = { status: "warning" };
      this.renderModelSelector();
      this.setAgentStatus("warning");
      this.appendModelsError(target, error);
    }
  }

  private async requestModels(
    target: OpenaiLaunchTarget | CursorLaunchTarget,
    signal: AbortSignal,
  ): Promise<ModelInfo[]> {
    const fetch = createProxyFetch(
      () => {
        if (
          atom.config.get("pulsar-assistant.proxyEnabled") === false
        ) {
          return "";
        }
        return atom.config.get("pulsar-assistant.proxyUrl");
      },
      () => {
        const timeout = atom.config.get("pulsar-assistant.timeoutMs");
        return typeof timeout === "number" ? timeout : 15000;
      },
    );
    if (target.kind === "openai") {
      return fetchOpenAiModels({
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        modelsUrl: target.modelsUrl,
        signal,
        fetch,
      });
    }
    return fetchCursorModels({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      signal,
      fetch,
    });
  }

  private renderNoAgentIdle(): void {
    const reason = resolveAgent(this.agentsConfig, this.selectedAgentId).reason;
    this.setLifecycleStatus(
      reason === "no-agents"
        ? "No agents configured \u2014 use the picker to add one."
        : "No agent selected \u2014 pick one from the menu.",
    );
    this.setAgentStatus("idle");
    this.refreshControls();
    this.updateChatPlaceholder();
  }

  private handleStartupError(error: unknown): void {
    const message = errorMessage(error);
    this.hideLoadingOverlay();
    this.setGeneratingState(null);
    this.appendError(message);
    this.agentExited = true;
    this.currentTokens = null;
    this.renderLiveRow();
    this.finishAgentTeardown("Startup failed.");
  }

  private buildUI(): void {
    this.element = createElement("div", { class: "pulsar-assistant" });
    this.element.tabIndex = -1;

    const header = createElement("div", { class: "pulsar-assistant-header" });

    const row1 = createElement("div", { class: "pulsar-assistant-header-row1" });

    const pickerWrap = createElement("div", { class: "pulsar-assistant-picker-wrap" });
    this.agentPicker = createElement("button", { class: "pulsar-assistant-picker" });
    this.agentPicker.setAttribute("aria-haspopup", "menu");
    this.agentPicker.setAttribute("aria-controls", this.agentMenuId);
    this.agentPicker.setAttribute("aria-expanded", "false");
    this.agentPicker.addEventListener("click", () => this.toggleAgentMenu());
    this.subscriptions.add(
      atom.tooltips.add(this.agentPicker, {
        title: () =>
          isLaunchedAgentStale(this.agentsConfig, this.session.launchedAgent?.id)
            ? "This agent was removed from config; pick another to switch."
            : "Switch agent",
        placement: "right",
      }),
    );
    this.agentMenu = createElement("div", { class: "pulsar-assistant-picker-menu", id: this.agentMenuId });
    this.agentMenu.setAttribute("role", "menu");
    this.agentMenu.setAttribute("aria-label", "Agents");
    this.agentMenu.style.display = "none";
    const onPickerKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.agentMenuOpen) {
        this.closeAgentMenu();
        this.agentPicker.focus();
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (!this.agentMenuOpen) this.openAgentMenu();
        this.focusAgentMenuItem("next");
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (!this.agentMenuOpen) this.openAgentMenu();
        this.focusAgentMenuItem("previous");
        return;
      }
      if (event.key === "Home" && this.agentMenuOpen) {
        event.preventDefault();
        this.focusAgentMenuItem("first");
        return;
      }
      if (event.key === "End" && this.agentMenuOpen) {
        event.preventDefault();
        this.focusAgentMenuItem("last");
      }
    };
    this.agentPicker.addEventListener("keydown", onPickerKey);
    this.agentMenu.addEventListener("keydown", onPickerKey);
    pickerWrap.appendChild(this.agentPicker);
    pickerWrap.appendChild(this.agentMenu);

    const onDocMouseDown = (event: MouseEvent) => {
      if (this.agentMenuOpen && !pickerWrap.contains(event.target as Node)) {
        this.closeAgentMenu();
      }
    };
    document.addEventListener("mousedown", onDocMouseDown, true);
    this.subscriptions.add(
      new Disposable(() =>
        document.removeEventListener("mousedown", onDocMouseDown, true),
      ),
    );

    this.restartButton = this.makeButton("Restart", () => this.restart());
    this.restartButton.classList.add("pulsar-assistant-restart");
    this.subscriptions.add(
      atom.tooltips.add(this.restartButton, { title: "Restart agent" }),
    );
    row1.appendChild(pickerWrap);

    this.modelSelectorWrap = createElement("div", { class: "pulsar-assistant-model-wrap", style: { display: "none" } });
    this.modelSelector = new ModelSelector(
      (id) => this.selectModel(id),
      () => this.modelSelectorDisabled(),
      () => this.modelSelectorDisabledReason(),
      () => {
        this.closeAgentMenu();
        this.closeSettingsMenu();
        this.closeAllConfigMenus();
      },
    );
    this.modelSelectorWrap.appendChild(this.modelSelector.element);
    row1.appendChild(this.modelSelectorWrap);

    this.contextProgressBar = new ContextProgressBar();
    row1.appendChild(this.contextProgressBar.element);

    this.balanceIndicator = new BalanceIndicator(() => {
      void this.refreshBalance();
    });
    row1.appendChild(this.balanceIndicator.element);

    const onModelDocClick = (event: MouseEvent) => {
      if (
        this.modelSelector?.isOpen &&
        !this.modelSelector.contains(event.target as Node)
      ) {
        this.modelSelector.closeMenu();
      }
    };
    document.addEventListener("click", onModelDocClick);
    this.subscriptions.add(
      new Disposable(() =>
        document.removeEventListener("click", onModelDocClick),
      ),
    );
    const onModelKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.modelSelector?.isOpen) {
        this.modelSelector.closeMenu();
        this.modelSelector.focusButton();
      }
    };
    document.addEventListener("keydown", onModelKeyDown);
    this.subscriptions.add(
      new Disposable(() =>
        document.removeEventListener("keydown", onModelKeyDown),
      ),
    );

    this.compactButton = createElement("button", { class: ["pulsar-assistant-compact-context", "icon", "icon-fold"], style: { display: "none" } });
    this.compactButton.setAttribute("aria-label", "Compact context");
    this.subscriptions.add(
      atom.tooltips.add(this.compactButton, {
        title: "Compact conversation context",
      }),
    );
    this.compactButton.addEventListener("click", () => {
      void this.compactContext();
    });

    this.sessionListView = new SessionListView({
      getSessions: () =>
        describeProjectSessions(this.projectSessions, {
          activeAgentId: this.session.launchedAgent?.id ?? this.selectedAgentId,
          agentNames: this.agentNames(),
          allowDelete: this.session.canDeleteSession(),
        }),
      getActiveSessionId: () => this.session.sessionId,
      onOpen: () => {
        void this.refreshProjectSessions();
      },
      onSelect: (id, cwd) => {
        this.openSession(id, cwd ?? undefined);
      },
      onDelete: (id, cwd) => {
        this.confirmDeleteSession(id, cwd ?? undefined);
      },
      addTooltip: (element, title) => atom.tooltips.add(element, { title }),
    });

    this.attachments = new PromptAttachmentsView({
      isPathInProjectRoots: (filePath) =>
        this.session.isPathInProjectRoots(filePath),
      supportsEmbeddedContext: () => this.session.supportsEmbeddedContext(),
      closeOtherMenus: () => this.closeAllConfigMenus(),
      onError: (message) => this.appendError(message),
      onItemsChanged: () => this.updateInputControls(),
    });

    this.newSessionButton = createElement("button", { class: ["pulsar-assistant-new-session", "icon", "icon-plus"], style: { display: "none" } });
    this.newSessionButton.setAttribute("aria-label", "New session");
    this.subscriptions.add(
      atom.tooltips.add(this.newSessionButton, { title: "New session" }),
    );
    this.newSessionButton.addEventListener("click", () => this.startNewSession());
    this.settingsView = new AgentSettingsView({
      closeOtherMenus: () => {
        this.closeAgentMenu();
        this.closeAllConfigMenus();
      },
      openBuildCommand: () => this.openBuildCommandModal(),
      openTestCommand: () => this.openTestCommandModal(),
      openAutoPinThreshold: () => this.openAutoPinThresholdModal(),
      openProxySettings: () => this.openProxyModal(),
      editConfiguration: () =>
        atom.commands.dispatch(this.element, "pulsar-assistant:edit-agents"),
      manageProjectsAndStorage: () =>
        atom.commands.dispatch(this.element, "pulsar-assistant:manage-projects"),
      getProjectPolicy: () => readProjectPolicy(this.projectRoot),
      getTarget: () => this.activeTarget?.kind === "openai" ? this.activeTarget : null,
      setMaxTurnRequests: (value) => setProjectMaxTurnRequests(this.projectRoot, value),
      setToolCallDelay: (value) => setProjectToolCallDelay(this.projectRoot, value),
      setCompactInterval: (value) => setProjectToolOutputCompactInterval(this.projectRoot, value),
      setApiFormat: (value) => this.applyApiFormat(value),
      setReasoningEffort: (value) => this.applyReasoningEffort(value),
      setWebSearch: (value) => this.applyWebSearch(value),
      reportError: (message) => this.appendError(message),
    });
    this.clearTrashButton = createElement("button", {
      class: ["pulsar-assistant-clear-trash", "icon", "icon-trashcan"],
    });
    this.clearTrashButton.setAttribute("aria-label", "Empty .toRemove");
    this.subscriptions.add(
      atom.tooltips.add(this.clearTrashButton, {
        title: "Empty .toRemove (files the agent deleted)",
        placement: "bottom",
      }),
    );
    this.clearTrashButton.addEventListener("click", () => {
      this.confirmEmptyTrash();
    });
    this.infoButton = createElement("button", { class: "pulsar-assistant-info-toggle", style: { display: "none" } });
    this.infoButton.textContent = "More\u2026";
    this.infoButton.setAttribute("aria-label", "Agent details");
    this.infoButton.setAttribute("aria-expanded", "false");
    this.infoButton.addEventListener("click", () =>
      this.setInfoPanelOpen(!this.infoPanelOpen),
    );
    this.subscriptions.add(
      atom.tooltips.add(this.infoButton, {
        title: "Show agent details and actions",
        placement: "bottom",
      }),
    );

    this.runtimeStatusEl = createElement("div", { class: "pulsar-assistant-header-row2" });
    this.liveStatusEl = createElement("span", { class: "pulsar-assistant-token-usage" });

    const rightGroup = createElement("div", { class: "pulsar-assistant-header-right" });
    rightGroup.appendChild(this.compactButton);
    rightGroup.appendChild(this.sessionListView.getToggleElement());
    rightGroup.appendChild(this.newSessionButton);
    rightGroup.appendChild(this.clearTrashButton);
    rightGroup.appendChild(this.settingsView.getElement());

    this.runtimeStatusEl.appendChild(this.infoButton);
    this.runtimeStatusEl.appendChild(this.liveStatusEl);

    row1.appendChild(rightGroup);
    header.appendChild(row1);
    header.appendChild(this.runtimeStatusEl);

    this.infoPanel = createElement("div", { class: "pulsar-assistant-info-panel", style: { display: "none" } });

    this.conversation = createElement("div", { class: "pulsar-assistant-conversation" });
    this.attachConversationScrollListener();

    this.conversationWrapper = createElement("div", { class: "pulsar-assistant-conversation-wrapper" });
    this.chatPlaceholder = new ChatPlaceholderView({
      onOpenAgentSettings: () => {
        atom.commands.dispatch(this.element, "pulsar-assistant:edit-agents");
      },
      agentName: () => resolveAgent(this.agentsConfig, this.selectedAgentId).agent?.name,
    });

    this.loadingOverlay = createElement("div", { class: "pulsar-assistant-loading-overlay", style: { display: "none" } });
    const loadingLabel = createElement("div", { class: "pulsar-assistant-loading-label" });
    loadingLabel.textContent = "Loading session\u2026";
    this.loadingOverlay.appendChild(loadingLabel);

    const footer = createElement("div", { class: "pulsar-assistant-footer" });

    this.pinnedFilesPanel = new PinnedFilesView({
      getPinnedFiles: () => this.session.getPinnedFiles(),
      unpinFile: (path) => this.session.unpinFile(path),
    });

    this.input = createElement("textarea", { class: ["pulsar-assistant-input", "native-key-bindings"] });
    this.input.setAttribute("rows", "3");
    this.input.setAttribute(
      "placeholder",
      "Ask the agent\u2026  (Enter to send, Shift+Enter for newline)",
    );
    this.input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (this.slashComposer.handleKeydown(event)) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.send();
      }
    });
    this.input.addEventListener("input", () => {
      this.slashComposer.update();
      this.updateContextProgress();
      this.updateInputControls();
    });

    const actions = createElement("div", { class: "pulsar-assistant-actions" });
    this.sendButton = this.makeButton("Send", () => this.send());
    this.sendButton.classList.add("pulsar-assistant-send");
    this.stopButton = this.makeButton("Stop", () => {
      this.setGeneratingState("stopping");
      this.cancelPendingFollow();
      this.session.cancel();
    });
    this.stopButton.classList.add("pulsar-assistant-stop");
    this.stopButton.disabled = true;

    this.autoApproveButton = createElement("button", { class: ["btn", "pulsar-assistant-auto-approve"] });
    this.autoApproveButton.textContent = "Permissions: Ask";
    this.autoApproveButton.setAttribute("aria-pressed", "false");
    this.autoApproveButton.addEventListener("click", () => {
      this.autoApprovePermissions = !this.autoApprovePermissions;
      this.permissionManager.setAutoApprove(this.autoApprovePermissions);
      this.updateAutoApproveButton();
    });
    this.subscriptions.add(
      atom.tooltips.add(this.autoApproveButton, {
        title:
          "Auto-approve permission prompts for this session using allow once.",
      }),
    );

    this.followButton = createElement("button", { class: ["btn", "pulsar-assistant-follow"] });
    this.followButton.textContent = "Follow: Off";
    this.followButton.setAttribute("aria-pressed", "false");
    this.followButton.addEventListener("click", () => {
      this.setFollowAgent(!this.followAgent);
    });
    this.subscriptions.add(
      atom.tooltips.add(this.followButton, {
        title:
          "Follow the agent: open and scroll to each file it works on for this session.",
      }),
      atom.workspace.onDidChangeActiveTextEditor((editor) => {
        if (!this.followAgent) return;
        const activePath = editor?.getPath();
        if (!activePath) return;
        if (this.followTargetPath && samePath(activePath, this.followTargetPath)) {
          return;
        }
        this.setFollowAgent(false);
      }),
    );

    actions.appendChild(this.attachments.getControlElement());
    actions.appendChild(this.buildConfigSelectors());
    for (const control of this.settingsView.getControls()) actions.appendChild(control);
    actions.appendChild(this.autoApproveButton);

    const actionButtons = createElement("div", { class: "pulsar-assistant-action-buttons" });

    this.includeReasoningCheckbox = createElement("input");
    this.includeReasoningCheckbox.type = "checkbox";
    this.includeReasoningCheckbox.checked =
      atom.config.get("pulsar-assistant.includeReasoning") !== false;
    this.includeReasoningCheckbox.addEventListener("change", () => {
      atom.config.set(
        "pulsar-assistant.includeReasoning",
        this.includeReasoningCheckbox.checked,
      );
    });
    const includeReasoningLabel = createElement("label", {
      class: "pulsar-assistant-include-reasoning",
    });
    includeReasoningLabel.appendChild(this.includeReasoningCheckbox);
    includeReasoningLabel.appendChild(document.createTextNode("Thoughts"));
    this.subscriptions.add(
      atom.tooltips.add(includeReasoningLabel, {
        title: "Show model reasoning in the composer status line.",
      }),
    );

    this.requestReasoningCheckbox = createElement("input");
    this.requestReasoningCheckbox.type = "checkbox";
    this.requestReasoningCheckbox.addEventListener("change", () => {
      this.applyIncludeReasoning(this.requestReasoningCheckbox.checked);
    });
    const requestReasoningLabel = createElement("label", {
      class: "pulsar-assistant-request-reasoning",
    });
    requestReasoningLabel.appendChild(this.requestReasoningCheckbox);
    requestReasoningLabel.appendChild(document.createTextNode("Ask reasoning"));
    this.subscriptions.add(
      atom.tooltips.add(requestReasoningLabel, {
        title:
          "Ask the model API to stream its reasoning (include_reasoning). Per-agent setting; changing it restarts the agent.",
      }),
    );

    this.includeUsageCheckbox = createElement("input");
    this.includeUsageCheckbox.type = "checkbox";
    this.includeUsageCheckbox.addEventListener("change", () => {
      setProjectIncludeUsage(this.projectRoot, this.includeUsageCheckbox.checked);
    });
    const includeUsageLabel = createElement("label", {
      class: "pulsar-assistant-include-usage",
    });
    includeUsageLabel.appendChild(this.includeUsageCheckbox);
    includeUsageLabel.appendChild(document.createTextNode("Include usage"));
    this.subscriptions.add(
      atom.tooltips.add(includeUsageLabel, {
        title:
          "Request token usage in streaming Chat Completions (stream_options.include_usage). Per-project setting; enabled by default for OpenAI-compatible agents.",
      }),
    );

    actionButtons.appendChild(includeReasoningLabel);
    actionButtons.appendChild(requestReasoningLabel);
    actionButtons.appendChild(includeUsageLabel);
    actionButtons.appendChild(this.followButton);
    actionButtons.appendChild(this.stopButton);
    actionButtons.appendChild(this.sendButton);

    this.slashComposer = new SlashComposer(
      {
        isBusy: () => this.isComposerBusy(),
        getCommands: () => this.session.currentAvailableCommands(),
        isEnabled: () => this.session.launchedAgent?.kind === "acp",
      },
      this.input,
    );
    this.subscriptions.add(this.slashComposer);

    footer.appendChild(this.attachments.getStripElement());
    footer.appendChild(this.statusBar.getElement());
    footer.appendChild(this.pinnedFilesPanel.getElement());
    footer.appendChild(this.slashComposer.element);
    footer.appendChild(actions);
    footer.appendChild(actionButtons);

    this.element.appendChild(header);
    this.element.appendChild(this.sessionListView.getPanelElement());
    this.element.appendChild(this.infoPanel);
    this.conversationWrapper.appendChild(this.conversation);
    this.conversationWrapper.appendChild(this.chatPlaceholder.getElement());
    this.conversationWrapper.appendChild(this.loadingOverlay);

    this.scrollToBottomButton = createElement("button", { class: ["pulsar-assistant-scroll-to-bottom", "icon", "icon-chevron-down"], style: { display: "none" } });
    this.scrollToBottomButton.textContent = "Scroll to bottom";
    this.scrollToBottomButton.setAttribute("aria-label", "Scroll to bottom");
    this.scrollToBottomButton.addEventListener("click", () => {
      this.stickToBottom = true;
      this.updateScrollToBottomButton();
      this.scrollToBottom();
    });
    this.conversationWrapper.appendChild(this.scrollToBottomButton);

    this.element.appendChild(this.conversationWrapper);
    this.element.appendChild(this.planBarView.getElement());
    this.element.appendChild(footer);

    this.renderPinnedFiles();
  }

  private makeButton(label: string, onClick: () => void): HTMLButtonElement {
    const button = createElement("button", { class: "btn" });
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  private renderPinnedFiles(): void {
    this.pinnedFilesPanel?.refresh();
  }

  private buildConfigSelectors(): HTMLElement {
    const container = elementFromHtml(CONFIG_SELECTORS);
    this.configSelectorsContainer = container;

    const onDocClick = (event: MouseEvent) => {
      for (const selector of this.configSelectors) {
        if (selector.isOpen && !selector.contains(event.target as Node)) {
          selector.closeMenu();
        }
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      for (const selector of this.configSelectors) {
        if (selector.isOpen) {
          selector.closeMenu();
          selector.focusButton();
        }
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    this.subscriptions.add({
      dispose: () => {
        document.removeEventListener("click", onDocClick);
        document.removeEventListener("keydown", onKeyDown);
      },
    });

    return container;
  }

  private applyApiFormat(value: "chat-completions" | "responses"): void {
    const target = this.activeTarget;
    if (!target || target.kind !== "openai") return;
    if (target.apiFormat === value) {
      this.settingsView.refresh();
      return;
    }
    setAgentApiFormat(target.id, value);
    this.relaunchActiveAgent();
  }

  private applyReasoningEffort(value: string): void {
    const target = this.activeTarget;
    if (!target || target.kind !== "openai") return;
    if ((target.reasoningEffort ?? "") === value) {
      this.settingsView.refresh();
      return;
    }
    setAgentReasoningEffort(target.id, value === "" ? null : value);
    this.relaunchActiveAgent();
  }

  private applyWebSearch(value: "off" | "auto" | "native" | "local"): void {
    const target = this.activeTarget;
    if (!target || target.kind !== "openai") return;
    if (target.webSearch === value) {
      this.settingsView.refresh();
      return;
    }
    setAgentWebSearch(target.id, value);
    this.relaunchActiveAgent();
  }

  private applyIncludeReasoning(value: boolean): void {
    const target = this.activeTarget;
    if (!target || target.kind !== "openai") return;
    if (target.includeReasoning === value) {
      this.refreshControls();
      return;
    }
    setAgentIncludeReasoning(target.id, value);
    this.relaunchActiveAgent();
  }

  private relaunchActiveAgent(): void {
    const config = readAgentsConfig();
    this.agentsConfig = config;
    const id = this.selectedAgentId;
    if (!id) return;
    const agent = config.agents[id];
    if (!agent) return;

    let target: LaunchTarget;
    try {
      target = toLaunchTarget(id, agent, this.selectedModelId ?? undefined);
    } catch (error) {
      this.appendError(errorMessage(error));
      this.refreshControls();
      return;
    }

    const launched = this.session.launchedAgent;
    const liveSameAgent =
      launchTargetsEqual(launched, target) &&
      this.session.sessionId != null &&
      !this.agentExited;
    if (liveSameAgent) {
      this.refreshControls();
      return;
    }

    if (this.session.running) {
      atom.confirm(
        {
          type: "warning",
          message: `Restart ${agent.name}?`,
          detail:
            "Changing the API format or reasoning effort restarts the agent and clears this conversation.",
          buttons: ["Restart", "Cancel"],
          defaultId: 1,
        },
        (response) => {
          if (response === 0) this.performSwitch(target);
          else this.refreshControls();
        },
      );
      return;
    }

    this.performSwitch(target);
  }

  private closeAllConfigMenus(): void {
    for (const selector of this.configSelectors) selector.closeMenu();
    this.modelSelector?.closeMenu();
    this.closeSettingsMenu();
  }

  private updateConfigSelectorsDisabled(): void {
    for (const selector of this.configSelectors) selector.updateDisabled();
  }

  private renderConfigSelectors(): void {
    const options = this.session.currentSessionConfigOptions();
    const selects = (options ?? []).filter(
      (o): o is SelectConfigOption => o.type === "select",
    );

    for (const selector of this.configSelectors) selector.dispose();
    this.configSelectors = [];
    this.configSelectorsContainer.replaceChildren();

    if (selects.length === 0) {
      this.configSelectorsContainer.style.display = "none";
      return;
    }
    this.configSelectorsContainer.style.display = "";

    for (const option of selects) {
      const configId = option.id;
      const selector = new ConfigSelector(
        (id, value) => this.selectConfigOption(id, value),
        () =>
          this.session.switching ||
          this.settingConfig.has(
            configLockKey(this.session.sessionId ?? "", configId),
          ),
        () => {
          this.closeAllConfigMenus();
          this.attachments.closeContextMenu();
        },
      );
      selector.render(option);
      this.configSelectors.push(selector);
      this.configSelectorsContainer.appendChild(selector.element);
    }
  }

  private selectConfigOption(configId: string, value: string): void {
    const options = this.session.currentSessionConfigOptions();
    const option = options?.find(
      (o): o is SelectConfigOption => o.id === configId && o.type === "select",
    );
    if (!option || option.currentValue === value) return;
    const sessionId = this.session.sessionId;
    const lockKey = configLockKey(sessionId ?? "", configId);
    if (this.session.switching || this.settingConfig.has(lockKey)) return;

    const previous = option.currentValue;
    option.currentValue = value;
    this.settingConfig.add(lockKey);
    this.renderConfigSelectors();
    this.session
      .setConfigOption(configId, value)
      .catch((error) => {
        if (option.currentValue === value) option.currentValue = previous;
        if (this.session.sessionId === sessionId) {
          this.appendError(
            errorMessage(error),
          );
        }
      })
      .finally(() => {
        this.settingConfig.delete(lockKey);
        if (this.session.sessionId === sessionId) {
          this.renderConfigSelectors();
        } else {
          this.updateConfigSelectorsDisabled();
        }
      });
  }

  private setFollowAgent(on: boolean): void {
    this.followAgent = on;
    if (!on) this.clearFollowEffects();
    this.updateFollowButton();
  }

  private updateFollowButton(): void {
    this.followButton.setAttribute("aria-pressed", String(this.followAgent));
    this.followButton.textContent = this.followAgent
      ? "Follow: On"
      : "Follow: Off";
    this.followButton.classList.toggle(
      "pulsar-assistant-follow--on",
      this.followAgent,
    );
  }

  private clearFollowEffects(): void {
    this.cancelPendingFollow();
    if (this.followFlashTimer !== null) {
      clearTimeout(this.followFlashTimer);
      this.followFlashTimer = null;
    }
    this.followTargetPath = null;
    this.followTargetLine = null;
    this.followMarker?.destroy();
    this.followMarker = null;
  }

  private cancelPendingFollow(): void {
    this.followGeneration++;
    if (this.followTimer !== null) {
      clearTimeout(this.followTimer);
      this.followTimer = null;
    }
    this.followPending = null;
  }

  private scheduleFollow(filePath: string, line?: number | null): void {
    if (
      this.followTargetPath &&
      samePath(filePath, this.followTargetPath) &&
      (line ?? null) === this.followTargetLine
    ) {
      return;
    }
    this.followPending = { path: filePath, line };
    if (this.followTimer !== null) return;
    this.followTimer = setTimeout(() => {
      this.followTimer = null;
      const pending = this.followPending;
      this.followPending = null;
      if (pending) {
        void this.followLocation(pending.path, pending.line).catch((error) => {
          console.error("[pulsar-assistant] follow failed", error);
        });
      }
    }, 150);
  }

  private async followLocation(
    filePath: string,
    line?: number | null,
  ): Promise<void> {
    const generation = ++this.followGeneration;
    const sessionId = this.session.sessionId;
    if (!(await this.isOpenableFile(filePath))) return;
    if (
      generation !== this.followGeneration ||
      !this.followAgent ||
      this.session.sessionId !== sessionId
    ) {
      return;
    }
    this.followTargetPath = filePath;
    this.followTargetLine = line ?? null;
    let editor: unknown;
    try {
      editor = await atom.workspace.open(filePath, {
        searchAllPanes: true,
        activatePane: false,
        pending: true,
      });
    } catch (error) {
      if (generation === this.followGeneration) {
        this.followTargetPath = null;
        this.followTargetLine = null;
      }
      console.error("[pulsar-assistant] follow open failed", error);
      return;
    }
    if (
      generation !== this.followGeneration ||
      !this.followAgent ||
      this.session.sessionId !== sessionId ||
      !(editor instanceof TextEditor)
    ) {
      return;
    }
    if (editor.isDestroyed()) {
      this.followTargetPath = null;
      this.followTargetLine = null;
      return;
    }
    const row = Math.min(
      Math.max(0, Number.isSafeInteger(line) ? line! : 0),
      Math.max(0, editor.getLineCount() - 1),
    );
    try {
      editor.scrollToBufferPosition([row, 0], { center: true });
      this.flashFollowLine(editor, row);
    } catch (error) {
      if (generation === this.followGeneration) {
        this.followTargetPath = null;
        this.followTargetLine = null;
      }
      throw error;
    }
  }

  private flashFollowLine(editor: TextEditor, row: number): void {
    this.followMarker?.destroy();
    if (this.followFlashTimer !== null) clearTimeout(this.followFlashTimer);
    const marker = editor.markBufferRange([
      [row, 0],
      [row, 0],
    ]);
    editor.decorateMarker(marker, {
      type: "line",
      class: "pulsar-assistant-follow-flash",
    });
    this.followMarker = marker;
    this.followFlashTimer = setTimeout(() => {
      this.followFlashTimer = null;
      marker.destroy();
      if (this.followMarker === marker) this.followMarker = null;
    }, 1200);
  }

  private updateAutoApproveButton(): void {
    this.autoApproveButton.setAttribute(
      "aria-pressed",
      String(this.autoApprovePermissions),
    );
    if (this.autoApprovePermissions) {
      this.autoApproveButton.textContent = "Permissions: Allow all";
      this.autoApproveButton.classList.add(
        "pulsar-assistant-auto-approve--on",
      );
    } else {
      this.autoApproveButton.textContent = "Permissions: Ask";
      this.autoApproveButton.classList.remove(
        "pulsar-assistant-auto-approve--on",
      );
    }
  }

  private expandPanel(panel: HTMLElement): void {
    panel.style.display = "";
    const delta = panel.offsetHeight;
    this.conversation.scrollTop += delta;
  }

  private collapsePanel(panel: HTMLElement): void {
    const delta = panel.offsetHeight;
    const savedScrollTop = this.conversation.scrollTop;
    panel.style.display = "none";
    void this.conversation.offsetHeight;
    this.conversation.scrollTop = Math.max(0, savedScrollTop - delta);
  }

  private openInfoPanel(): void {
    this.setInfoPanelOpen(true);
  }

  private setInfoPanelOpen(open: boolean): void {
    if (open && !this.storedAgentInfo && !this.agentExited) return;
    if (open === this.infoPanelOpen) {
      if (open) this.renderInfoPanel();
      return;
    }
    this.infoPanelOpen = open;
    if (open) {
      this.renderInfoPanel();
      this.expandPanel(this.infoPanel);
    } else {
      this.collapsePanel(this.infoPanel);
    }
    this.infoButton.setAttribute("aria-expanded", String(this.infoPanelOpen));
  }

  private renderPill(): void {
    const info = this.storedAgentInfo;
    const hasPanel = info != null || this.agentExited;
    this.infoButton.style.display = hasPanel ? "" : "none";
    this.renderLiveRow();
  }

  private renderInfoPanel(): void {
    this.infoPanel.innerHTML = "";
    const info = this.storedAgentInfo;
    const caps = this.storedCapabilities;

    const header = createElement("div", { class: "pulsar-assistant-info-header" });
    const title = createElement("span", { class: "pulsar-assistant-info-title" });
    title.textContent = "Agent details";
    const actions = createElement("div", { class: "pulsar-assistant-info-actions" });
    actions.appendChild(this.restartButton);
    header.appendChild(title);
    header.appendChild(actions);
    this.infoPanel.appendChild(header);

    const addRow = (label: string, content: HTMLElement | string): void => {
      const row = createElement("div", { class: "pulsar-assistant-info-row" });
      const lbl = createElement("span", { class: "pulsar-assistant-info-label" });
      lbl.textContent = label;
      row.appendChild(lbl);
      if (typeof content === "string") {
        const val = createElement("span", { class: "pulsar-assistant-info-value" });
        val.textContent = content;
        row.appendChild(val);
      } else {
        row.appendChild(content);
      }
      this.infoPanel.appendChild(row);
    };

    const infoTable = (value: unknown): HTMLElement | null => {
      const rows = flattenInfoRows(value);
      if (rows.length === 0) return null;
      const wrap = createElement("div", { class: "pulsar-assistant-info-table" });
      const table = document.createElement("table");
      const body = document.createElement("tbody");
      for (const item of rows) {
        const row = document.createElement("tr");
        const key = createElement("td", { class: "pulsar-assistant-info-key" });
        key.textContent = item.key;
        const val = createElement("td", { class: "pulsar-assistant-info-table-value" });
        val.textContent = item.value;
        row.appendChild(key);
        row.appendChild(val);
        body.appendChild(row);
      }
      table.appendChild(body);
      wrap.appendChild(table);
      return wrap;
    };

    if (!info) {
      const statusContent = createElement("div", { class: "pulsar-assistant-info-version" });
      const statusValue = createElement("span", { class: "pulsar-assistant-info-value" });
      statusValue.textContent = this.lifecycleStatus || "Not connected.";
      statusContent.appendChild(statusValue);
      addRow("Status", statusContent);
      return;
    }

    const agentName = info.title || info.name;
    if (agentName) addRow("Agent", agentName);

    const modelId = this.currentModelId();
    if (modelId) addRow("Model", modelId);
    const modelDescription = this.currentModelDescription();
    if (modelDescription) addRow("Model description", modelDescription);

    const versionValue = createElement("span", { class: "pulsar-assistant-info-value" });
    versionValue.textContent = info.version;
    const versionContent = createElement("div", { class: "pulsar-assistant-info-version" });
    versionContent.appendChild(versionValue);
    addRow("Version", versionContent);

    addRow("Capabilities", caps ? (infoTable(caps) ?? "none reported") : "none reported");

    const meta = info._meta;
    if (meta && Object.keys(meta).length > 0) {
      const table = infoTable(meta);
      if (table) addRow("Meta", table);
    }
  }

  private send(): void {
    if (this.isComposerBusy()) return;
    this.slashComposer.close();
    this.slashComposer.hideHint();
    void this.sendPrompt();
  }

  private isComposerBusy(): boolean {
    return (
      this.session.running ||
      this.session.switching ||
      this.preparingPrompt ||
      this.permissionManager.isAwaitingAuth()
    );
  }

  private async sendPrompt(): Promise<void> {
    const text = this.input.value.trim();
    const currentSession = this.session;
    let context: MaterializedContext[] = [];

    this.preparingPrompt = true;
    this.updateInputControls();
    try {
      context = await this.attachments.materialize();
      this.attachments.clear();
    } catch (error) {
      this.appendError(errorMessage(error));
      return;
    } finally {
      if (this.session === currentSession) {
        this.preparingPrompt = false;
        this.updateInputControls();
      }
    }

    if (text.length === 0 && context.length === 0) return;
    this.input.value = "";
    this.clearModelsErrors();
    this.updateContextProgress();
    this.updateInputControls();
    const userMessageId = newMessageId();
    this.appendUserMessage(text, context, userMessageId);
    this.endStreamingBlocks();
    this.userEchoSkipCount++;
    this.sendButton.disabled = true;

    this.session
      .prompt(text, context, userMessageId)
      .catch((error) => {
        if (this.session !== currentSession) return;
        this.userEchoSkipCount--;
        this.appendError(error.message || String(error));
        this.setAgentStatus("error");
      })
      .finally(() => {
        if (this.session !== currentSession) return;
        this.stopButton.disabled = true;
        this.setGeneratingState(null);
        this.updateInputControls();
      });
  }

  private resetSessionForRelaunch(): void {
    this.lastApiUsage = null;
    this.subscriptions.remove(this.eventSubscription);
    this.session.dispose();
    this.session = new AgentSession(this.projectRoot);
    this.eventSubscription = this.session.onEvent((event) =>
      this.handleEvent(event),
    );
    this.subscriptions.add(this.eventSubscription);
    this.clearConversation();
    this.slashComposer.close();
    this.slashComposer.hideHint();
    this.attachments.setVisible(false);
    this.resetAgentChrome();
    this.resetSessionsChrome();
    this.setAgentStatus("idle");
    this.renderLiveRow();
    this.stopButton.disabled = true;
    this.autoApprovePermissions = false;
    this.permissionManager.setAutoApprove(false);
    this.updateAutoApproveButton();
    this.setFollowAgent(false);
    this.userEchoSkipCount = 0;
  }

  private restart(): void {
    this.resetSessionForRelaunch();
    this.setLifecycleStatus("Idle \u2014 type a message to start the agent.");
    this.updateInputControls();
    this.ensureStarted();
  }

  private switchAgent(id: string): void {
    const config = readAgentsConfig();
    this.agentsConfig = config;
    const agent = config.agents[id];
    if (!agent) {
      this.renderAgentPicker();
      return;
    }
    let target: LaunchTarget;
    try {
      target = toLaunchTarget(id, agent);
    } catch (error) {
      this.appendError(errorMessage(error));
      this.renderAgentPicker();
      return;
    }

    const launched = this.session.launchedAgent;
    const liveSameAgent =
      launchTargetsEqual(launched, target) &&
      this.session.sessionId != null &&
      !this.agentExited;
    if (liveSameAgent) {
      this.selectedAgentId = id;
      if (config.activeAgentId !== id) this.setActiveAgentId(id);
      this.renderAgentPicker();
      return;
    }

    if (this.session.running) {
      atom.confirm(
        {
          type: "warning",
          message: `Switch to ${agent.name}?`,
          detail:
            "The current agent is still responding. Switching stops it and clears this conversation.",
          buttons: ["Switch", "Cancel"],
          defaultId: 1,
        },
        (response) => {
          if (response === 0) this.performSwitch(target);
        },
      );
      return;
    }

    this.performSwitch(target);
  }

  private performSwitch(
    target: LaunchTarget,
    sessionToLoad?: { id: string; cwd?: string },
  ): void {
    this.selectedAgentId = target.id;
    this.selectedModelId =
      target.kind === "openai" || target.kind === "cursor" ? target.model : null;
    if (readAgentsConfig().activeAgentId !== target.id) {
      this.setActiveAgentId(target.id);
    }
    this.resetSessionForRelaunch();
    this.activeTarget = target;
    if (target.kind === "openai" || target.kind === "cursor") {
      void this.fetchModelsForTarget(target);
    } else {
      this.resetModelState();
    }
    void this.refreshBalance();
    this.setLifecycleStatus(`Starting ${target.name}\u2026`);
    this.refreshControls();

    if (sessionToLoad) {
      this.session
        .start(target)
        .then(() => {
          this.updateContextProgress();
          this.updateInputControls();
          this.renderSessionControls();
          this.switchToSession(sessionToLoad.id, sessionToLoad.cwd);
        })
        .catch((error) => {
          if (!isStartupCancellation(error)) this.handleStartupError(error);
        });
      return;
    }

    this.ensureStarted();
  }

  private setActiveAgentId(id: string): void {
    setActiveAgentId(id);
    this.agentsConfig = readAgentsConfig();
    this.selectedAgentId = id;
  }

  private pickerSelectedId(): string | null {
    const launched = this.session.launchedAgent;
    if (launched && !isLaunchedAgentStale(this.agentsConfig, launched.id)) {
      return launched.id;
    }
    return resolveAgent(this.agentsConfig, this.selectedAgentId).id ?? null;
  }

  private agentPickerLabel(): string {
    const launched = this.session.launchedAgent;
    if (launched) {
      return isLaunchedAgentStale(this.agentsConfig, launched.id)
        ? `${launched.name} (removed)`
        : launched.name;
    }
    const resolved = resolveAgent(this.agentsConfig, this.selectedAgentId);
    return resolved.agent ? resolved.agent.name : "Select agent\u2026";
  }

  private renderAgentPicker(): void {
    this.agentPicker.textContent = this.agentPickerLabel();
    const stale = isLaunchedAgentStale(
      this.agentsConfig,
      this.session.launchedAgent?.id,
    );
    this.agentPicker.classList.toggle("is-stale", stale);

    this.agentMenu.innerHTML = "";
    const groups = groupAgents(this.agentsConfig.agents);
    const selectedId = this.pickerSelectedId();
    for (const group of groups) {
      const header = createElement("div", { class: "pulsar-assistant-picker-group" });
      header.textContent =
        group.type === "openai"
          ? "API"
          : group.type === "cursor"
            ? "Cursor"
            : "ACP";
      this.agentMenu.appendChild(header);
      for (const [id, agent] of group.entries) {
        const item = createElement("button", { class: "pulsar-assistant-picker-item" });
        item.setAttribute("role", "menuitem");
        if (id === selectedId) {
          item.classList.add("is-active");
          item.setAttribute("aria-current", "true");
        }
        item.textContent = agent.name;
        item.addEventListener("click", () => {
          this.closeAgentMenu();
          this.switchAgent(id);
        });
        this.agentMenu.appendChild(item);
      }
    }
    if (groups.length === 0) {
      const empty = createElement("div", { class: "pulsar-assistant-picker-empty" });
      empty.textContent = "No agents configured";
      this.agentMenu.appendChild(empty);
    }
    this.refreshSessionsList();
  }

  private agentMenuItems(): HTMLButtonElement[] {
    return Array.from(
      this.agentMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    );
  }

  private focusAgentMenuItem(
    direction: "first" | "last" | "next" | "previous",
  ): void {
    const items = this.agentMenuItems();
    if (items.length === 0) return;
    const active = document.activeElement;
    const currentIndex = items.indexOf(active as HTMLButtonElement);
    let nextIndex = 0;
    if (direction === "last") {
      nextIndex = items.length - 1;
    } else if (direction === "next") {
      nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
    } else if (direction === "previous") {
      nextIndex =
        currentIndex >= 0
          ? (currentIndex - 1 + items.length) % items.length
          : items.length - 1;
    }
    items[nextIndex].focus();
  }

  private toggleAgentMenu(): void {
    if (this.agentMenuOpen) this.closeAgentMenu();
    else this.openAgentMenu();
  }

  private openAgentMenu(): void {
    this.renderAgentPicker();
    this.closeSettingsMenu();
    this.agentMenu.style.display = "";
    this.agentMenuOpen = true;
    this.agentPicker.setAttribute("aria-expanded", "true");
  }

  private closeAgentMenu(): void {
    this.agentMenu.style.display = "none";
    this.agentMenuOpen = false;
    this.agentPicker.setAttribute("aria-expanded", "false");
  }

  private closeSettingsMenu(): void {
    this.settingsView.close();
  }

  private openBuildCommandModal(): void {
    const policy = readProjectPolicy(this.projectRoot);
    BuildCommandModal.show({
      projectRoot: this.projectRoot,
      currentCommand: policy.buildCommand,
      onSave: (command) => {
        setProjectBuildCommand(this.projectRoot, command);
      },
    });
  }

  private openTestCommandModal(): void {
    const policy = readProjectPolicy(this.projectRoot);
    TestCommandModal.show({
      projectRoot: this.projectRoot,
      currentCommand: policy.testCommand,
      onSave: (command) => {
        setProjectTestCommand(this.projectRoot, command);
      },
    });
  }

  private openAutoPinThresholdModal(): void {
    const policy = readProjectPolicy(this.projectRoot);
    AutoPinThresholdModal.show({
      projectRoot: this.projectRoot,
      currentThreshold: policy.autoPinThreshold,
      onSave: (threshold) => {
        setProjectAutoPinThreshold(this.projectRoot, threshold);
      },
    });
  }

  private openProxyModal(): void {
    const current =
      atom.config.get<string>("pulsar-assistant.proxyUrl") ?? null;
    const enabled =
      atom.config.get("pulsar-assistant.proxyEnabled") !== false;
    const timeout = atom.config.get("pulsar-assistant.timeoutMs");
    const timeoutMs =
      typeof timeout === "number" && timeout >= 1000 ? timeout : 15000;
    ProxyModal.show({
      currentUrl: typeof current === "string" ? current : null,
      proxyEnabled: enabled,
      timeoutMs,
      onSave: (data) => {
        atom.config.set("pulsar-assistant.proxyEnabled", data.enabled);
        atom.config.set("pulsar-assistant.timeoutMs", data.timeoutMs);
        if (data.url) {
          atom.config.set("pulsar-assistant.proxyUrl", data.url);
        } else {
          atom.config.unset("pulsar-assistant.proxyUrl");
        }
      },
    });
  }

  private resetSessionsChrome(): void {
    this.sessionListView.setBusy(false);
    this.sessionListView.close();
    this.newSessionButton.style.display = "none";
    // The project sessions stay listed: restarting an agent does not change
    // which sessions the project has.
    this.refreshSessionsList();
    this.sessionConversationCache.clear();
    this.sessionLiveState.clear();
    this.planBarView.clearActivePlan();
  }

  private resetAgentChrome(): void {
    this.storedAgentInfo = null;
    this.storedCapabilities = null;
    this.currentTokens = null;
    this.agentExited = false;
    this.settingConfig.clear();
    this.resetModelState();
    this.renderLiveRow();
    this.renderConfigSelectors();
    this.renderModelSelector();
    this.renderPill();
    this.infoPanel.style.display = "none";
    this.infoPanel.innerHTML = "";
    this.infoPanelOpen = false;
    this.infoButton.setAttribute("aria-expanded", "false");
  }

  private finishAgentTeardown(statusText: string): void {
    this.endAwaitingAuth();
    this.setLifecycleStatus(statusText);
    this.setAgentStatus("error");
    this.openInfoPanel();
    this.resetSessionsChrome();
    this.stopButton.disabled = true;
    this.updateInputControls();
    this.endStreamingBlocks();
  }

  private clearConversation(): void {
    this.conversation.innerHTML = "";
    this.resetConversationState();
    this.updateChatPlaceholder();
  }

  private resetConversationState(): void {
    this.toolCallManager.clear();
    this.permissionManager.clearSessionApprovedKinds();
    this.permissionManager.removeAuthCard();
    this.conversationTooltips.dispose();
    this.conversationTooltips = new CompositeDisposable();
    this.planBarView.clearActivePlan();
    this.preparingPrompt = false;
    this.attachments.clear();
    this.endStreamingBlocks();
    this.stickToBottom = true;
    this.generatingIndicator = null;
    this.statusBar.clear();
  }

  private startNewSession(): void {
    if (this.session.running || this.session.switching) return;
    this.lastApiUsage = null;
    this.sessionListView.close();
    this.stashActiveSessionLiveState();
    const currentId = this.session.sessionId;
    if (currentId) this.stashConversation(currentId);
    else this.clearConversation();
    this.resetLiveRow();
    this.permissionManager.setAutoApprove(false);
    this.autoApprovePermissions = false;
    this.updateAutoApproveButton();
    this.setFollowAgent(false);
    this.userEchoSkipCount = 0;
    this.session
      .newSession()
      .then(() => {
        this.input.focus();
        this.updateContextProgress();
        this.updateInputControls();
        void this.refreshProjectSessions();
      })
      .catch((error) => {
        if (currentId) this.rollbackConversation(currentId);
        this.appendError(errorMessage(error));
      });
  }

  private openSession(id: string, cwd?: string): void {
    if (this.session.running || this.session.switching) {
      this.statusBar.setText(
        "Wait for the current response to finish before switching sessions.",
        4000,
      );
      return;
    }

    const entry = this.projectSessions.find((session) => session.id === id);
    if (!entry) {
      this.switchToSession(id, cwd);
      return;
    }

    const agent = this.agentsConfig.agents[entry.agentId];
    if (!agent) {
      this.appendError(
        `Session "${entry.title || id}" belongs to unknown agent "${entry.agentId}".`,
      );
      return;
    }

    let target: LaunchTarget;
    try {
      target = toLaunchTarget(entry.agentId, agent);
    } catch (error) {
      this.appendError(errorMessage(error));
      return;
    }

    const sameAgent =
      launchTargetsEqual(this.session.launchedAgent, target) && !this.agentExited;
    if (sameAgent) {
      this.switchToSession(id, cwd ?? entry.cwd);
      return;
    }

    this.performSwitch(target, { id, cwd: cwd ?? entry.cwd });
  }

  private switchToSession(id: string, cwd?: string): void {
    if (this.session.running || this.session.switching) return;
    if (id === this.session.sessionId) return;
    this.lastApiUsage = null;
    this.sessionListView.close();
    this.stashActiveSessionLiveState();
    const currentId = this.session.sessionId;
    if (currentId) this.stashConversation(currentId);

    if (this.session.isSessionLoaded(id)) {
      this.resetConversationState();
      const cached = this.sessionConversationCache.get(id);
      if (cached !== undefined) this.swapInConversation(cached);
      this.planBarView.syncSession(id);
      this.session.activateCachedSession(id);
      this.restoreLiveState(id);
      this.permissionManager.setAutoApprove(false);
      this.autoApprovePermissions = false;
      this.updateAutoApproveButton();
      this.setFollowAgent(false);
      this.userEchoSkipCount = 0;
      this.input.focus();
      this.updateContextProgress();
      this.updateInputControls();
      this.refreshSessionsList();
      return;
    }

    this.showLoadingOverlay();
    this.resetConversationState();
    this.permissionManager.setAutoApprove(false);
    this.autoApprovePermissions = false;
    this.updateAutoApproveButton();
    this.setFollowAgent(false);
    this.userEchoSkipCount = 0;

    this.session
      .loadSession(id, cwd)
      .then(() => {
        this.hideLoadingOverlay();
        this.restoreLiveState(id);
        this.planBarView.syncSession(id);
        this.input.focus();
        this.updateContextProgress();
        this.updateInputControls();
        this.refreshSessionsList();
      })
      .catch((error) => {
        this.hideLoadingOverlay();
        if (currentId) this.rollbackConversation(currentId);
        this.appendError(errorMessage(error));
      });
  }

  private stashConversation(id: string): void {
    this.planBarView.syncSession(id);
    this.sessionConversationCache.set(id, this.conversation);
    this.swapInFreshConversation();
  }

  private rollbackConversation(id: string): void {
    const prev = this.sessionConversationCache.get(id);
    if (prev) {
      this.swapInConversation(prev);
      this.planBarView.syncSession(id);
    }
  }

  private swapInFreshConversation(): void {
    const fresh = createElement("div", { class: "pulsar-assistant-conversation" });
    this.swapInConversation(fresh);
    this.resetConversationState();
  }

  private swapInConversation(node: HTMLElement): void {
    this.conversation.remove();
    this.conversation = node;
    this.conversationWrapper.insertBefore(
      this.conversation,
      this.loadingOverlay,
    );
    this.attachConversationScrollListener();
    this.stickToBottom = true;
    this.scrollToBottom();
  }

  private showLoadingOverlay(): void {
    this.loadingOverlay.style.display = "";
  }

  private hideLoadingOverlay(): void {
    this.loadingOverlay.style.display = "none";
  }

  private setGeneratingState(state: "working" | "awaiting" | "stopping" | null): void {
    if (!state) {
      this.generatingIndicator?.remove();
      this.generatingIndicator = null;
      this.updateChatPlaceholder();
      return;
    }

    if (!this.generatingIndicator) {
      const el = createElement("div", { class: "pulsar-assistant-generating" });
      const icon = createElement("span", { class: "pulsar-assistant-generating-spinner" });
      const label = createElement("span", { class: "pulsar-assistant-generating-label" });
      el.appendChild(icon);
      el.appendChild(label);

      this.generatingIndicator = el;
      this.conversation.appendChild(el);
    }

    const label = this.generatingIndicator.querySelector(
      ".pulsar-assistant-generating-label",
    );
    const messages = {
      working: "Working\u2026",
      awaiting: "Awaiting permission\u2026",
      stopping: "Stopping\u2026",
    };
    if (label) label.textContent = messages[state];
    this.scrollToBottom();
  }

  private handleEvent(event: AgentEvent): void {
    switch (event.type) {
      case "status":
        this.setLifecycleStatus(event.text);
        break;
      case "status-note":
        this.statusBar.setText(event.text);
        break;
      case "connection-status":
        this.handleConnectionStatus(event.status, event.attempt);
        break;
      case "thought":
        this.currentTurnThought += event.text;
        this.statusBar.setText(this.currentTurnThought);
        break;
      case "initialized":
        this.storedAgentInfo = event.info;
        this.storedCapabilities = event.capabilities;
        this.agentExited = false;
        this.renderPill();
        this.attachments.setVisible(Boolean(event.supportsImages));
        this.attachments.refresh();
        break;
      case "ready":
        this.hideLoadingOverlay();
        this.setAgentStatus(this.modelWarning ? "warning" : "ready");
        this.agentExited = false;
        this.setLifecycleStatus("");
        this.syncSessionModel(event.modelId);
        this.renderSessionControls();
        this.renderConfigSelectors();
        this.renderModelSelector();
        this.updateContextProgress();
        this.updateInputControls();
        void this.refreshBalance();
        break;
      case "turn-start":
        this.slashComposer.close();
        this.currentTurnThought = "";
        this.planBarView.clearCompletedActivePlanEntries();
        this.setAgentStatus("working");
        this.stopButton.disabled = false;
        this.setGeneratingState("working");
        this.updateInputControls();
        this.updateSessionControls();
        this.statusBar.clear();
        break;
      case "turn-end":
        this.setAgentStatus(this.modelWarning ? "warning" : "ready");
        this.stopButton.disabled = true;
        this.setGeneratingState(null);
        this.updateInputControls();
        this.updateSessionControls();
        this.endStreamingBlocks();
        this.renderModelSelector();
        this.planBarView.snapshotCompletedPlan();
        if (event.stopReason && event.stopReason !== "end_turn") {
          this.appendNote(`Turn stopped: ${event.stopReason}`);
        }
        this.session.refreshSessionList();
        this.updateContextProgress();
        this.statusBar.clear();
        void this.refreshBalance();
        break;
      case "pinned-files-changed":
        this.lastApiUsage = null;
        this.renderPinnedFiles();
        this.toolCallManager.refreshPinStates();
        this.updateContextProgress();
        break;
      case "update":
        this.handleUpdate(event.sessionId, event.update);
        break;
      case "permission":
        this.permissionManager.renderPermission(
          this.conversation,
          event.params,
          event.respond,
        );
        break;
      case "auth-required":
        this.permissionManager.renderAuthPicker(
          this.conversation,
          event.methods,
          event.respond,
        );
        this.setAgentStatus("awaiting");
        this.setLifecycleStatus("Agent authentication required.");
        this.updateInputControls();
        this.updateSessionControls();
        break;
      case "permissions-cancelled":
        this.permissionManager.markPendingPermissionsCancelled(this.conversation);
        break;
      case "file-written":
        break;
      case "session-list":
        void this.refreshProjectSessions();
        break;
      case "stderr":
        break;
      case "error":
        this.setAgentStatus("error");
        this.appendError(event.message);
        break;
      case "exit":
        this.agentExited = true;
        this.currentTokens = null;
        this.renderLiveRow();
        this.finishAgentTeardown(
          event.code !== null
            ? `Agent exited with code ${event.code}.`
            : event.signal !== null
              ? `Agent exited with signal ${event.signal}.`
              : "Agent exited.",
        );
        break;
    }
  }

  private handleUpdate(
    sessionId: acp.SessionId,
    update: acp.SessionUpdate,
  ): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        this.appendChunk("agent", update.messageId, update.content);
        break;
      case "agent_thought_chunk":
        this.appendChunk("thought", update.messageId, update.content);
        break;
      case "user_message_chunk":
        this.appendChunk("user", update.messageId, update.content);
        break;
      case "tool_call":
      case "tool_call_update":
        this.toolCallManager.renderToolCall(this.conversation, update as ToolUpdate);
        if (
          update.sessionUpdate === "tool_call_update" &&
          (update.status === "completed" || update.status === "failed")
        ) {
          this.updateContextProgress();
      this.updateInputControls();
        }
        break;
      case "plan":
        this.planBarView.setActivePlan(update.entries || [], sessionId);
        break;
      case "config_option_update":
        this.renderConfigSelectors();
        break;
      case "available_commands_update":
        this.slashComposer.update();
        break;
      case "usage_update":
        if (
          typeof update.used === "number" &&
          typeof update.size === "number"
        ) {
          this.currentTokens = `${update.used}\u202f/\u202f${update.size} tokens`;
          this.rememberLiveState(sessionId, this.currentTokens);
          this.renderLiveRow();
        }
        break;
      case "session_info_update":
        this.applySessionInfoUpdate(sessionId, update);
        break;
    }
  }

  private contentToText(content: acp.ContentBlock | null | undefined): string {
    if (!content) return "";
    switch (content.type) {
      case "text":
        return content.text || "";
      case "resource_link":
        return content.uri
          ? `[${content.name || content.uri}](${content.uri})`
          : content.name || "";
      case "resource":
        return "[resource]";
      case "image":
        return "[image]";
      case "audio":
        return "[audio]";
      default:
        return "";
    }
  }

  private appendChunk(
    role: string,
    messageId: acp.MessageId | null | undefined,
    content: acp.ContentBlock,
  ): void {
    const text = this.contentToText(content);
    if (!text) return;
    if (role === "user" && this.userEchoSkipCount > 0) {
      this.userEchoSkipCount--;
      return;
    }
    const streamMessageId = messageId ?? null;
    if (
      this.streamRole !== role ||
      this.streamMessageId !== streamMessageId ||
      !this.streamBody
    ) {
      this.endStreamingBlocks();
      this.streamBody = this.appendMessage(role, "", streamMessageId);
      this.streamRole = role;
      this.streamMessageId = streamMessageId;
    }
    this.streamRawText += text;
    this.messageRawMarkdown.set(this.streamBody, this.streamRawText);
    this.scheduleStreamRender();
    this.scrollToBottom();
  }

  private scheduleStreamRender(): void {
    if (this.streamRenderHandle !== null) return;
    this.streamRenderHandle = requestAnimationFrame(() => {
      this.streamRenderHandle = null;
      this.flushStreamRender();
    });
  }

  private flushStreamRender(): void {
    if (!this.streamBody) return;
    this.renderMarkdown(this.streamBody, this.streamRawText);
    this.scrollToBottom();
  }

  private endStreamingBlocks(): void {
    if (this.streamRenderHandle !== null) {
      cancelAnimationFrame(this.streamRenderHandle);
      this.streamRenderHandle = null;
    }
    if (this.streamBody && this.streamRawText) {
      this.renderMarkdown(this.streamBody, this.streamRawText);
      this.scrollToBottom();
    }
    this.streamRole = null;
    this.streamMessageId = null;
    this.streamBody = null;
    this.streamRawText = "";
  }

  private renderMarkdown(el: HTMLElement, text: string): void {
    renderMarkdownHtml(el, text);
    el.classList.add("pulsar-assistant-markdown");
  }

  private appendMessage(
    role: string,
    text: string,
    messageId?: string | null,
  ): HTMLElement {
    const message = createElement("div", { class: ["pulsar-assistant-message", `pulsar-assistant-message--${role}`] });
    if (messageId) {
      message.dataset.messageId = messageId;
    }

    const header = createElement("div", {
      class: "pulsar-assistant-message-header",
    });

    const label = createElement("div", { class: "pulsar-assistant-message-role" });
    const labels: Record<string, string> = {
      user: "You",
      agent: "Agent",
      thought: "Thinking",
      note: "Note",
    };
    label.textContent = labels[role] || role;

    const body = createElement("div", { class: "pulsar-assistant-message-body" });
    body.textContent = text;
    this.messageRawMarkdown.set(body, text);

    header.appendChild(label);
    if (role === "user" || role === "agent") {
      const actions = createElement("div", {
        class: "pulsar-assistant-message-actions",
      });
      actions.appendChild(this.buildCopyButton(body));
      if (messageId) {
        actions.appendChild(this.buildDeleteButton("message", messageId));
      }
      header.appendChild(actions);
    }

    message.appendChild(header);
    message.appendChild(body);
    this.conversation.appendChild(message);
    this.scrollToBottom();
    return body;
  }

  private appendUserMessage(
    text: string,
    context: MaterializedContext[] = [],
    userMessageId?: string,
  ): void {
    const body = this.appendMessage("user", text, userMessageId);
    this.renderMarkdown(body, text);
    if (context.length > 0) {
      const strip = createElement("div", { class: "pulsar-assistant-message-context" });
      for (const item of context) {
        strip.appendChild(this.attachments.makeContextChip(item.kind, item.label));
      }
      body.appendChild(strip);
    }
  }

  private buildCopyButton(body: HTMLElement): HTMLButtonElement {
    const button = createElement("button", {
      class: ["icon", "icon-clippy", "pulsar-assistant-item-copy"],
    }) as HTMLButtonElement;
    button.type = "button";
    button.title = "Copy raw Markdown";
    button.setAttribute("aria-label", "Copy raw Markdown");
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const raw = this.messageRawMarkdown.get(body) ?? body.textContent ?? "";
      atom.clipboard.write(raw);
      button.classList.remove("icon-clippy");
      button.classList.add("icon-check", "is-copied");
      if (resetTimer !== null) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        resetTimer = null;
        button.classList.remove("icon-check", "is-copied");
        button.classList.add("icon-clippy");
      }, 1500);
    });
    return button;
  }

  private buildDeleteButton(
    kind: "message" | "tool_call",
    id: string,
  ): HTMLButtonElement {
    const button = createElement("button", {
      class: ["icon", "icon-trashcan", "pulsar-assistant-item-delete"],
    }) as HTMLButtonElement;
    button.type = "button";
    button.title = "Delete from context";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.handleDeleteItem(kind, id);
    });
    return button;
  }

  private findItemElement(
    kind: "message" | "tool_call",
    id: string,
  ): HTMLElement | null {
    const selector =
      kind === "message"
        ? ".pulsar-assistant-message"
        : ".pulsar-assistant-tool";
    const attribute =
      kind === "message" ? "messageId" : "toolCallId";
    for (const el of this.conversation.querySelectorAll<HTMLElement>(
      selector,
    )) {
      if (el.dataset[attribute] === id) return el;
    }
    return null;
  }

  private async handleDeleteItem(
    kind: "message" | "tool_call",
    id: string,
  ): Promise<void> {
    if (!this.session) return;
    let removed: boolean;
    try {
      removed = await this.session.deleteContextItem(id);
    } catch {
      removed = false;
    }
    if (!removed) {
      this.appendError(
        "Could not delete this context item. It may not be supported by the current session.",
      );
      return;
    }
    if (kind === "tool_call") {
      // removeToolView disposes the tooltip and removes both the DOM element
      // and its entry from the tool view map.
      this.toolCallManager.removeToolView(id);
    } else {
      this.findItemElement("message", id)?.remove();
    }
    this.lastApiUsage = null;
    this.updateContextProgress();
    this.updateChatPlaceholder();
  }

  /** Thin wrappers keeping the file helpers aware of the project roots. */
  private isOpenableFile(filePath: string): Promise<boolean> {
    return checkOpenableFile(filePath, (target) =>
      this.session.isPathInProjectRoots(target),
    );
  }

  private openLocation(filePath: string, line?: number | null): Promise<void> {
    return openFileLocation(filePath, line, (target) =>
      this.session.isPathInProjectRoots(target),
    );
  }

  private pinFile(filePath: string): void {
    void (async () => {
      try {
        await this.session.pinFile(filePath);
      } catch (error) {
        this.statusBar.setText(errorMessage(error));
        setTimeout(() => {
          if (!this.currentTurnThought) this.statusBar.clear();
        }, 4000);
      }
    })();
  }

  private appendNote(text: string): void {
    this.appendMessage("note", text);
    this.scrollToBottom();
  }

  private appendError(text: string, extraClasses: string[] = []): void {
    this.conversation.appendChild(buildErrorElement(text, extraClasses));
    this.scrollToBottom();
    this.updateChatPlaceholder();
  }

  private clearModelsErrors(): void {
    for (const element of this.conversation.querySelectorAll(
      ".pulsar-assistant-models-error",
    )) {
      element.remove();
    }
    this.updateChatPlaceholder();
  }

  private describeModelsRequest(
    target: OpenaiLaunchTarget | CursorLaunchTarget,
  ): string {
    if (target.kind === "openai") return target.modelsUrl;
    return `${target.baseUrl.replace(/\/+$/, "")}/models`;
  }

  private formatHttpError(error: unknown, url?: string): string {
    const message = errorMessage(error);
    const status = (error as { status?: unknown } | null)?.status;
    const body = (error as { body?: unknown } | null)?.body;
    const lines: string[] = [];
    if (url) lines.push(`Request: ${url}`);
    lines.push(message);
    if (typeof status === "number") lines.push(`HTTP status: ${status}`);
    if (typeof body === "string" && body.trim() !== "") {
      lines.push(`Response body: ${body.trim()}`);
    }
    return lines.join("\n");
  }

  private appendModelsError(
    target: OpenaiLaunchTarget | CursorLaunchTarget,
    error: unknown,
  ): void {
    this.appendError(
      `Model list request failed\n\n${this.formatHttpError(
        error,
        this.describeModelsRequest(target),
      )}`,
      ["pulsar-assistant-models-error"],
    );
  }

  private endAwaitingAuth(): void {
    if (!this.permissionManager.isAwaitingAuth()) return;
    this.permissionManager.removeAuthCard();
    this.setLifecycleStatus("");
    this.setAgentStatus(this.modelWarning ? "warning" : "ready");
    this.updateInputControls();
    this.updateSessionControls();
  }

  private renderSessionControls(): void {
    this.compactButton.style.display =
      this.session.sessionId && this.session.canCompactContext() ? "" : "none";
    this.newSessionButton.style.display = "";
    this.session.refreshSessionList();
    void this.refreshProjectSessions();
  }

  private updateSessionControls(): void {
    const busy = this.session.running || this.session.switching;
    this.sessionListView.setBusy(busy);
    this.compactButton.disabled = false;
    this.newSessionButton.disabled = busy;
    this.updateChatPlaceholder();
  }

  /**
   * Sessions of the project across every agent. Comes from the session storage
   * rather than from the backend, so it also works before the agent is started.
   */
  private async refreshProjectSessions(): Promise<void> {
    const requestId = ++this.sessionsRequestId;
    let sessions: ProjectSessionEntry[];
    try {
      sessions = await this.session.listProjectSessions();
    } catch {
      sessions = [];
    }
    if (requestId !== this.sessionsRequestId) return;
    this.sessionsLoaded = true;
    this.projectSessions = sessions;
    this.refreshSessionsList();
  }

  private refreshSessionsList(): void {
    this.sessionListView.refresh();
    this.updateChatPlaceholder();
  }

  /** On panel open the list shows up right away while the chat is still empty. */
  private autoOpenSessionsList(): void {
    if (this.session.running || this.session.switching) return;
    if (this.conversation.childElementCount > 0) return;
    // With no agent configured nothing can be opened, and the first-run setup
    // help should stay readable instead of being covered by the panel.
    if (Object.keys(this.agentsConfig.agents).length === 0) return;
    this.sessionListView.openIfAvailable();
  }

  private updateChatPlaceholder(): void {
    if (!this.sessionsLoaded) {
      // Nothing is known about the project yet; do not flash a wrong hint.
      this.chatPlaceholder.setState("hidden");
      return;
    }
    this.chatPlaceholder.setState(
      resolveChatPlaceholderKind({
        busy: this.session.running || this.session.switching,
        hasMessages: this.conversation.childElementCount > 0,
        agentCount: Object.keys(this.agentsConfig.agents).length,
        sessionCount: this.projectSessions.length,
        hasActiveSession: Boolean(this.session.sessionId),
        hasFreshActiveSession: this.activeSessionIsFresh(),
      }),
    );
  }

  /** True when the active session is stored and holds no messages yet. */
  private activeSessionIsFresh(): boolean {
    const id = this.session.sessionId;
    if (!id) return false;
    const entry = this.projectSessions.find((session) => session.id === id);
    return Boolean(entry && entry.stored && entry.messageCount <= 1);
  }

  /** Config id to display name, used for sessions of other agents. */
  private agentNames(): Record<string, string> {
    const names: Record<string, string> = {};
    for (const [id, agent] of Object.entries(this.agentsConfig.agents)) {
      names[id] = agent.name || id;
    }
    return names;
  }

  private confirmEmptyTrash(): void {
    const trashDir = path.join(this.projectRoot, ".toRemove");
    void fs.promises
      .readdir(trashDir)
      .then((entries) => {
        if (entries.length === 0) {
          atom.notifications.addInfo(".toRemove is already empty");
          return;
        }
        atom.confirm(
          {
            type: "warning",
            message: "Empty .toRemove?",
            detail:
              "Permanently delete all files the agent moved to .toRemove in this project? This cannot be undone.",
            buttons: ["Empty trash", "Cancel"],
            defaultId: 1,
          },
          (response) => {
            if (response === 0) this.emptyTrash(trashDir);
          },
        );
      })
      .catch(() => {
        atom.notifications.addInfo(".toRemove is already empty");
      });
  }

  private emptyTrash(trashDir: string): void {
    fs.promises
      .rm(trashDir, { recursive: true, force: true })
      .then(() => {
        atom.notifications.addSuccess(".toRemove emptied");
      })
      .catch((error) => {
        this.appendError(errorMessage(error));
      });
  }

  private confirmDeleteSession(id: string, cwd?: string): void {
    if (this.session.running || this.session.switching) return;
    const entry = this.projectSessions.find((session) => session.id === id);
    const title = entry?.title || id;
    atom.confirm(
      {
        type: "warning",
        message: `Delete session "${title}"?`,
        detail: "This cannot be undone.",
        buttons: ["Delete", "Cancel"],
        defaultId: 1,
      },
      (response) => {
        if (response === 0) this.performDeleteSession(id, cwd);
      },
    );
  }

  private performDeleteSession(id: string, cwd?: string): void {
    this.sessionLiveState.delete(id);
    this.sessionConversationCache.delete(id);
    this.planBarView.removeSession(id);
    const wasActive = id === this.session.sessionId;
    this.session
      .deleteSession(id, cwd)
      .then(() => {
        if (wasActive) {
          this.clearConversation();
          this.resetLiveRow();
          this.setAgentStatus("ready");
          this.renderSessionControls();
          this.updateInputControls();
        } else {
          void this.refreshProjectSessions();
        }
      })
      .catch((error) => {
        this.appendError(errorMessage(error));
      });
  }

  private applySessionInfoUpdate(
    sessionId: string,
    update: acp.SessionInfoUpdate,
  ): void {
    const existing = this.projectSessions.find(
      (session) => session.id === sessionId,
    );
    if (existing) {
      if (update.title) existing.title = update.title;
      const updatedAt = parseSessionTimestamp(update.updatedAt ?? null);
      if (updatedAt) existing.updatedAt = updatedAt;
      this.refreshSessionsList();
    } else {
      void this.refreshProjectSessions();
    }
  }

  private stashActiveSessionLiveState(): void {
    const id = this.session.sessionId;
    if (id) this.rememberLiveState(id, this.currentTokens);
  }

  private rememberLiveState(sessionId: string, tokens: string | null): void {
    this.sessionLiveState.set(sessionId, tokens);
  }

  private restoreLiveState(sessionId: string): void {
    this.currentTokens = this.sessionLiveState.get(sessionId) ?? null;
    this.renderLiveRow();
  }

  private resetLiveRow(): void {
    this.currentTokens = null;
    this.renderLiveRow();
  }

  private renderLiveRow(): void {
    const pieces: string[] = [];
    if (this.lifecycleStatus) pieces.push(this.lifecycleStatus);
    if (this.currentTokens) pieces.push(this.currentTokens);
    this.liveStatusEl.textContent = pieces.join(" \u2014 ");
  }

  private updateLiveStatusTraffic(): void {
    this.renderLiveRow();
  }

  private attachConversationScrollListener(): void {
    this.conversation.addEventListener("scroll", () => {
      const atBottom =
        this.conversation.scrollHeight -
          this.conversation.scrollTop -
          this.conversation.clientHeight <
        20;
      this.stickToBottom = atBottom;
      this.updateScrollToBottomButton();
    });
  }

  private updateScrollToBottomButton(): void {
    this.scrollToBottomButton.style.display = this.stickToBottom ? "none" : "";
  }

  private scrollToBottom(): void {
    if (!this.stickToBottom) return;
    this.conversation.scrollTop = this.conversation.scrollHeight;
  }

  private setLifecycleStatus(text: string): void {
    this.lifecycleStatus = text;
    this.renderLiveRow();
    if (this.infoPanelOpen) this.renderInfoPanel();
  }

  private setAgentStatus(status: AgentStatus): void {
    this.element.dataset.agentStatus = status;
    this.statusReporter?.report(this, status, this.activeAgentName);
  }

  private handleConnectionStatus(
    status: "connecting" | "reconnecting" | "connected",
    attempt?: number,
  ): void {
    if (status === "reconnecting") {
      this.setAgentStatus("reconnecting");
      this.statusBar.setText(`Reconnect (${attempt ?? 1}/3)\u2026`);
    } else if (status === "connecting") {
      this.setAgentStatus("connecting");
      this.statusBar.setText("Connect\u2026");
    } else {
      this.setAgentStatus("working");
      this.statusBar.clear();
    }
  }

  private updateInputControls(): void {
    const busy = this.isComposerBusy();
    const noSession = !this.session.sessionId && !this.session.switching;
    this.input.disabled = noSession;
    this.sendButton.disabled = busy || noSession || this.input.value.trim().length === 0;
    this.updateConfigSelectorsDisabled();
    this.attachments.refresh();
    this.attachments.setEnabled(!noSession);
  }

  /** Composer attachments, also reachable from the menu commands. */
  addActiveFileContext(editor: TextEditor | null | undefined): void {
    this.attachments.addActiveFileContext(editor ?? undefined);
  }

  addSelectionContext(editor: TextEditor | null | undefined): void {
    this.attachments.addSelectionContext(editor ?? undefined);
  }

  /**
   * Called by the host on every panel open. Sessions are listed from storage,
   * so the list and the chat hint do not have to wait for the agent to start.
   */
  onPanelShown(): void {
    void this.refreshProjectSessions().then(() => {
      this.autoOpenSessionsList();
    });
  }

  ensureStarted(): void {
    this.isShown = true;
    this.onPanelShown();
    const target = this.activeTarget;
    if (!target) {
      this.balanceIndicator.setBalance(null);
      this.renderNoAgentIdle();
      return;
    }
    void this.refreshBalance();
    this.setLifecycleStatus(`Starting ${target.name}\u2026`);
    this.updateInputControls();
    this.session
      .start(target)
      .then(() => {
        this.updateContextProgress();
        this.updateInputControls();
        this.renderSessionControls();
      })
      .catch((error) => {
        if (!isStartupCancellation(error)) {
          this.handleStartupError(error);
        }
      });
  }

  private async compactContext(): Promise<void> {
    const sessionId = this.session.sessionId;
    if (!sessionId) return;
    try {
      const result = await this.session.compactContext(sessionId);
      if (result.deferred) {
        this.statusBar.setText(
          "Context will be compacted before the next request.",
          5000,
        );
      } else if (result.compactedCount > 0) {
        this.lastApiUsage = null;
        this.statusBar.setText(
          `Removed ${result.compactedCount} tool call${result.compactedCount === 1 ? "" : "s"} and results from the conversation context.`,
          5000,
        );
      } else {
        this.statusBar.setText(
          "No tool calls to remove from current context.",
          4000,
        );
      }
      this.updateContextProgress();
      this.updateInputControls();
    } catch (err) {
      const msg = errorMessage(err);
      this.statusBar.setText(`Failed to compact context: ${msg}`, 5000);
    }
  }

  private async refreshBalance(): Promise<void> {
    this.balanceFetchController?.abort();
    this.balanceFetchController = null;
    const generation = ++this.balanceFetchGeneration;
    const target = this.activeTarget;
    if (
      !target ||
      target.kind !== "openai" ||
      !supportsProviderBalance(target.baseUrl)
    ) {
      this.balanceIndicator.setBalance(null);
      return;
    }
    const controller = new AbortController();
    this.balanceFetchController = controller;
    try {
      const fetch = createProxyFetch(
        () => {
          if (
            atom.config.get("pulsar-assistant.proxyEnabled") === false
          ) {
            return "";
          }
          return atom.config.get("pulsar-assistant.proxyUrl");
        },
        () => {
          const timeout = atom.config.get("pulsar-assistant.timeoutMs");
          return typeof timeout === "number" ? timeout : 15000;
        },
      );
      const balance = await fetchProviderBalance({
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        signal: controller.signal,
        fetch,
      });
      if (
        generation !== this.balanceFetchGeneration ||
        controller.signal.aborted
      ) {
        return;
      }
      this.balanceIndicator.setBalance(balance);
    } catch {
      if (
        generation !== this.balanceFetchGeneration ||
        controller.signal.aborted
      ) {
        return;
      }
      this.balanceIndicator.setBalance(null);
    }
  }

  destroy(): void {
    this.balanceFetchController?.abort();
    this.balanceIndicator.dispose();
    this.statusReporter?.clear(this);
    this.permissionManager.removeAuthCard();
    this.toolCallManager.clear();
    this.statusBar.clear();
    this.clearFollowEffects();
    this.subscriptions.dispose();
    this.conversationTooltips.dispose();
    this.sessionListView.dispose();
    this.settingsView.dispose();
    this.chatPlaceholder.dispose();
    this.attachments.dispose();
    this.session.dispose();
    this.element.remove();
  }
}
