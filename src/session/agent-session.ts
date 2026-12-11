import * as path from "path";
import * as acp from "@agentclientprotocol/sdk";
import {
  buildContextBlock,
  ContextAttachment,
} from "../util";
import {
  DEFAULT_AUTO_PIN_THRESHOLD,
  PINNED_FILES_LIMIT,
  PINNED_FILE_MAX_LINES,
} from "../constants";
import { estimateTokens } from "../token-estimate";
import type { LaunchTarget } from "../agent-config";
import {
  deleteStoredSession,
  loadPinnedFiles,
  savePinnedFiles,
  type PinnedFileEntry,
} from "../session-storage";
import type { StoredContextMessage } from "../session-storage";
import { CFG_PROJECTS, resolveProjectPolicy } from "../project-policy";
import {
  listProjectSessions as listStoredProjectSessions,
  mergeProjectSessions,
  parseSessionTimestamp,
  type ProjectSessionEntry,
} from "./project-sessions";
import { EditorBackend, PulsarEditorBackend } from "../editor";
import { toProjectRelativePath } from "../paths";
import { ProjectFileTree } from "../file-btree";
import { ProjectFileTreeManager } from "./file-tree-manager";
import {
  AgentBackend,
  AcpCliBackend,
  BuiltinBackend,
  CursorBackend,
} from "./backends";
import {
  AgentEvent,
  Listener,
  StartupCancelled,
  isStartupCancellation,
} from "./types";

export type { AgentEvent, Listener, LaunchTarget };
export { StartupCancelled, isStartupCancellation };

export class AgentSession {
  private listeners = new Set<Listener>();
  private backend: AgentBackend | null = null;
  private fileTreeManager: ProjectFileTreeManager;
  private readonly editor: EditorBackend;

  running = false;
  switching = false;
  private starting: Promise<void> | null = null;
  private launchTarget: LaunchTarget | null = null;
  private startedTarget: LaunchTarget | null = null;
  private sessionListGeneration = 0;
  private pinnedFiles: PinnedFileEntry[] = [];
  private pinnedTokensEstimate = 0;
  private readonly pinnedReady: Promise<void>;

  constructor(
    private readonly projectRoot: string,
    editor?: EditorBackend,
  ) {
    if (!path.isAbsolute(projectRoot)) {
      throw new Error(
        `Pulsar Assistant project folder must be an absolute path: ${projectRoot}`,
      );
    }
    this.editor = editor ?? new PulsarEditorBackend();
    this.fileTreeManager = new ProjectFileTreeManager(
      this.projectRoot,
      this.editor,
    );
    this.pinnedReady = loadPinnedFiles(this.fileTreeManager.getStorageDir())
      .then(async (files) => {
        this.pinnedFiles = files;
        if (this.pinnedFiles.length > 0) {
          await this.refreshPinnedTokensEstimate();
          this.emit({
            type: "pinned-files-changed",
            files: this.getPinnedFiles(),
          });
        }
      })
      .catch((error) => {
        console.error("[pulsar-assistant] failed to load pinned files", error);
        this.pinnedFiles = [];
        this.pinnedTokensEstimate = 0;
      });
  }

  getPinnedFiles(): string[] {
    return this.pinnedFiles.map((entry) => entry.path);
  }

  getPinnedTokensEstimate(): number {
    return this.pinnedTokensEstimate;
  }

  private async refreshPinnedTokensEstimate(): Promise<void> {
    if (this.pinnedFiles.length === 0) {
      this.pinnedTokensEstimate = 0;
      return;
    }
    let total = 20; // header overhead
    for (const entry of this.pinnedFiles) {
      const absolute = path.resolve(this.projectRoot, entry.path);
      try {
        const { content: raw } = await this.editor.readTextFile(absolute);
        const lines = raw.split(/\r?\n/);
        const clipped =
          lines.length > PINNED_FILE_MAX_LINES
            ? lines.slice(0, PINNED_FILE_MAX_LINES).join("\n")
            : raw;
        total += 12 + estimateTokens(entry.path) + estimateTokens(clipped);
      } catch {
        total += 16 + estimateTokens(entry.path);
      }
    }
    this.pinnedTokensEstimate = total;
  }

  private async persistPinnedFiles(): Promise<void> {
    try {
      await savePinnedFiles(
        this.fileTreeManager.getStorageDir(),
        this.pinnedFiles,
      );
    } catch (error) {
      console.error("[pulsar-assistant] failed to save pinned files", error);
    }
  }

  async pinFile(filePath: string): Promise<boolean> {
    await this.pinnedReady;
    const rel = toProjectRelativePath(this.projectRoot, filePath);
    const existing = this.pinnedFiles.find((entry) => entry.path === rel);
    if (existing) {
      // An explicit pin (user or model) upgrades an auto-pin to permanent.
      if (!existing.manual) {
        existing.manual = true;
        await this.persistPinnedFiles();
        await this.refreshPinnedTokensEstimate();
        this.emit({ type: "pinned-files-changed", files: this.getPinnedFiles() });
        return true;
      }
      return false;
    }
    if (this.pinnedFiles.length >= PINNED_FILES_LIMIT) {
      // Make room by evicting the least-read auto-pin. Manual pins are
      // permanent and never evicted by the automatic pin system.
      if (!(await this.evictLeastReadAutoPin())) {
        throw new Error(
          `Cannot pin more than ${PINNED_FILES_LIMIT} files to context.`,
        );
      }
    }
    this.pinnedFiles.push({ path: rel, manual: true });
    await this.persistPinnedFiles();
    await this.backend?.compactPinnedFileMessages?.(
      path.resolve(this.projectRoot, rel),
    );
    await this.refreshPinnedTokensEstimate();
    this.emit({ type: "pinned-files-changed", files: this.getPinnedFiles() });
    return true;
  }

  async unpinFile(filePath: string): Promise<boolean> {
    await this.pinnedReady;
    const rel = toProjectRelativePath(this.projectRoot, filePath);
    if (!(await this.removePinnedEntryAndReset(rel))) return false;
    await this.persistPinnedFiles();
    await this.refreshPinnedTokensEstimate();
    this.emit({ type: "pinned-files-changed", files: this.getPinnedFiles() });
    return true;
  }

  /**
   * Records a read_file call against file statistics and auto-pins the file
   * once it crosses the project's `autoPinThreshold`. Auto-pinned files bubble
   * up by read count: when the pin limit is reached, the least-read auto-pin
   * is evicted first, while manual pins stay put.
   */
  async recordFileRead(filePath: string): Promise<void> {
    await this.pinnedReady;
    let rel: string;
    try {
      rel = toProjectRelativePath(this.projectRoot, filePath);
    } catch {
      return;
    }
    const count = await this.fileTreeManager.recordFileRead(filePath);
    if (count <= 0) return;
    const threshold = this.autoPinThreshold() ?? DEFAULT_AUTO_PIN_THRESHOLD;
    if (threshold < 1 || count < threshold) return;
    if (this.pinnedFiles.some((entry) => entry.path === rel)) return;
    await this.autoPinFile(rel, count);
  }

  private autoPinThreshold(): number | null {
    return resolveProjectPolicy(
      this.projectRoot,
      this.editor.getProjectConfig(CFG_PROJECTS),
    ).autoPinThreshold;
  }

  private readCountOf(relPath: string): number {
    return this.fileTreeManager.getFileTree().getReadCount(relPath);
  }

  private leastReadAutoPin(): PinnedFileEntry | null {
    let victim: PinnedFileEntry | null = null;
    let victimCount = Number.POSITIVE_INFINITY;
    for (const entry of this.pinnedFiles) {
      if (entry.manual) continue;
      const count = this.readCountOf(entry.path);
      if (count < victimCount) {
        victim = entry;
        victimCount = count;
      }
    }
    return victim;
  }

  private removePinnedEntry(relPath: string): boolean {
    const index = this.pinnedFiles.findIndex((entry) => entry.path === relPath);
    if (index === -1) return false;
    this.pinnedFiles.splice(index, 1);
    return true;
  }

  /** Removes a pinned entry and resets its read counter to avoid instant re-pin. */
  private async removePinnedEntryAndReset(relPath: string): Promise<boolean> {
    if (!this.removePinnedEntry(relPath)) return false;
    await this.fileTreeManager.resetReadCount(
      path.resolve(this.projectRoot, relPath),
    );
    return true;
  }

  private async evictLeastReadAutoPin(): Promise<boolean> {
    const victim = this.leastReadAutoPin();
    if (!victim) return false;
    return this.removePinnedEntryAndReset(victim.path);
  }

  private async autoPinFile(relPath: string, readCount: number): Promise<void> {
    if (this.pinnedFiles.length >= PINNED_FILES_LIMIT) {
      const victim = this.leastReadAutoPin();
      if (!victim) return;
      // Only replace the least-read auto-pin when the new file is read more.
      if (this.readCountOf(victim.path) >= readCount) return;
      await this.removePinnedEntryAndReset(victim.path);
    }
    this.pinnedFiles.push({ path: relPath, manual: false });
    await this.persistPinnedFiles();
    await this.backend?.compactPinnedFileMessages?.(
      path.resolve(this.projectRoot, relPath),
    );
    await this.refreshPinnedTokensEstimate();
    this.emit({ type: "pinned-files-changed", files: this.getPinnedFiles() });
  }

  get sessionId(): string | null {
    return this.backend?.sessionId ?? null;
  }

  getFileTree(): ProjectFileTree {
    return this.fileTreeManager.getFileTree();
  }

  onEvent(callback: Listener): { dispose: () => void } {
    this.listeners.add(callback);
    return { dispose: () => this.listeners.delete(callback) };
  }

  private handleBackendEvent(event: AgentEvent): void {
    if (event.type === "file-written" && this.pinnedFiles.length > 0) {
      try {
        const rel = toProjectRelativePath(this.projectRoot, event.path);
        if (this.pinnedFiles.some((entry) => entry.path === rel)) {
          void this.refreshPinnedTokensEstimate();
        }
      } catch {
        // ignore outside-project path
      }
    }
    this.emit(event);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[pulsar-assistant] event listener failed", error);
      }
    }
  }

  get launchedAgent(): LaunchTarget | null {
    return this.startedTarget;
  }

  get currentTarget(): LaunchTarget | null {
    return this.launchTarget;
  }

  get currentModel(): string | null {
    const backendModel = this.backend?.currentModel?.();
    if (backendModel) return backendModel;
    const target = this.launchTarget;
    return target && (target.kind === "openai" || target.kind === "cursor")
      ? target.model
      : null;
  }

  canSetModel(): boolean {
    return this.backend?.canSetModel() ?? true;
  }

  canCompactContext(): boolean {
    return this.backend?.compactContext != null;
  }

  setModel(model: string): void {
    if (this.backend && !this.backend.canSetModel()) return;
    this.rememberSessionModel(model);
    this.backend?.setModel(model);
  }

  private rememberSessionModel(model: string | null): void {
    if (!model) return;
    if (
      this.launchTarget &&
      (this.launchTarget.kind === "openai" || this.launchTarget.kind === "cursor")
    ) {
      this.launchTarget = { ...this.launchTarget, model };
    }
    if (
      this.startedTarget &&
      (this.startedTarget.kind === "openai" || this.startedTarget.kind === "cursor")
    ) {
      this.startedTarget = { ...this.startedTarget, model };
    }
  }

  start(target: LaunchTarget): Promise<void> {
    if (this.sessionId) {
      if (this.launchTarget?.id === target.id) return Promise.resolve();
      return Promise.reject(
        new Error("Cannot switch agents on a live session."),
      );
    }
    if (this.starting) {
      if (this.launchTarget?.id === target.id) return this.starting;
      return Promise.reject(
        new Error("The agent is still starting; try again."),
      );
    }
    this.launchTarget = target;
    const pending = this._start().catch((error) => {
      if (this.starting === pending) this.cleanupFailedStartup();
      throw error;
    });
    this.starting = pending;
    return pending;
  }

  private async _start(): Promise<void> {
    const target = this.launchTarget;
    if (!target) throw new Error("No agent configured.");
    this.startedTarget = target;
    this.teardownBackend();

    const cwd = await this.editor.resolveSessionCwd(this.projectRoot);

    const resolveProxyUrl = (): string | null | undefined => {
      if (
        this.editor.getProjectConfig<boolean>("pulsar-assistant.proxyEnabled") ===
        false
      ) {
        return undefined;
      }
      return (
        this.editor.getProjectConfig<string>("pulsar-assistant.proxyUrl") ||
        undefined
      );
    };

    const resolveTimeoutMs = (): number | null | undefined =>
      this.editor.getProjectConfig<number>("pulsar-assistant.timeoutMs") ||
      undefined;

    if (target.kind === "openai") {
      this.backend = new BuiltinBackend(
        target,
        this.projectRoot,
        this.editor,
        this.fileTreeManager,
        (event: AgentEvent) => this.handleBackendEvent(event),
        this,
        resolveProxyUrl,
        resolveTimeoutMs,
      );
    } else if (target.kind === "cursor") {
      this.backend = new CursorBackend(
        target,
        this.projectRoot,
        this.fileTreeManager.getStorageDir(),
        (event: AgentEvent) => this.emit(event),
        resolveProxyUrl,
      );
    } else {
      this.backend = new AcpCliBackend(
        target,
        this.projectRoot,
        this.editor,
        this.fileTreeManager,
        (event: AgentEvent) => this.emit(event),
        (code, signal) => this.emit({ type: "exit", code, signal }),
      );
    }

    if (!this.backend) throw new Error("Backend failed to initialize.");
    await this.fileTreeManager.ensureInitialized();
    await this.fileTreeManager.resetAllReadCounts();
    await this.backend.start(cwd);
    const modelId = this.backend.currentModel?.() ?? this.currentModel;
    this.rememberSessionModel(modelId);
    this.starting = null;

    this.emit({
      type: "ready",
      source: "start",
      modelId,
    });
    this.refreshSessionList();
  }

  private cleanupFailedStartup(): void {
    this.starting = null;
    this.startedTarget = null;
    this.teardownBackend();
  }

  private teardownBackend(): void {
    if (this.backend) {
      this.backend.dispose();
      this.backend = null;
    }
  }

  currentSessionConfigOptions(): acp.SessionConfigOption[] | null {
    return this.backend?.currentSessionConfigOptions() ?? null;
  }

  currentAvailableCommands(): acp.AvailableCommand[] {
    return this.backend?.currentAvailableCommands() ?? [];
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    if (!this.backend) {
      throw new Error("Agent is not connected.");
    }
    await this.backend.setConfigOption(configId, value);
  }

  async prompt(
    text: string,
    attachments: ContextAttachment[] = [],
    userMessageId?: string,
  ): Promise<acp.PromptResponse> {
    if (this.running) {
      throw new Error("The agent is already responding.");
    }
    if (!this.backend || !this.sessionId) {
      throw new Error("Agent session is not ready.");
    }
    this.running = true;
    this.emit({ type: "turn-start" });
    let response: acp.PromptResponse | undefined;
    try {
      const blocks: acp.ContentBlock[] = [];
      const includeHostContext =
        this.backend.supportsEmbeddedContext() &&
        this.editor.isHostContextEnabled();

      if (includeHostContext) {
        const hint = this.editor.buildHostContextHint();
        if (hint) {
          blocks.push({ type: "text", text: hint });
        }
      }

      for (const att of attachments) {
        blocks.push(buildContextBlock(att));
      }

      if (text.length > 0) {
        blocks.push({ type: "text", text });
      }

      response = await this.backend.prompt(blocks, userMessageId);
      this.refreshSessionList();
      return response;
    } finally {
      this.running = false;
      this.emit({ type: "turn-end", stopReason: response?.stopReason });
    }
  }

  cancel(): void {
    // `running` remains true until prompt() settles. Clearing it here allowed
    // a second prompt to race the still-cancelling backend request.
    this.backend?.cancel();
  }

  supportsImages(): boolean {
    return this.backend?.supportsImages() ?? false;
  }

  supportsEmbeddedContext(): boolean {
    return this.backend?.supportsEmbeddedContext() ?? false;
  }

  async isPathInProjectRoots(filePath: string): Promise<boolean> {
    if (!path.isAbsolute(filePath)) return false;
    const base = this.backend?.sessionCwd ?? this.projectRoot;
    const roots = await this.editor.allowedRealRoots(base);
    return this.editor.isPathInRoots(filePath, roots);
  }

  private async assertSessionCwdAllowed(
    cwd: string,
    action: "load" | "delete",
  ): Promise<void> {
    if (!path.isAbsolute(cwd)) {
      throw new Error(
        `Refusing to ${action} session with non-absolute working directory: ${cwd}`,
      );
    }
    const roots = await this.editor.allowedRealRoots(
      this.backend?.sessionCwd ?? this.projectRoot,
    );
    if (!(await this.editor.isPathInRoots(cwd, roots))) {
      throw new Error(`Refusing to ${action} session outside the project: ${cwd}`);
    }
  }

  canListSessions(): boolean {
    return this.backend?.canListSessions() ?? false;
  }

  canLoadSession(): boolean {
    return this.backend?.canLoadSession() ?? false;
  }

  canDeleteSession(): boolean {
    return this.backend?.canDeleteSession() ?? false;
  }

  isSessionLoaded(id: string): boolean {
    return this.backend?.isSessionLoaded(id) ?? false;
  }

  /**
   * Sessions of this project across all agents. Unlike the backend listing it
   * works before the agent is started, so the UI can offer them on panel open.
   */
  async listProjectSessions(): Promise<ProjectSessionEntry[]> {
    let entries: ProjectSessionEntry[];
    try {
      entries = await listStoredProjectSessions(
        this.fileTreeManager.getStorageDir(),
      );
    } catch {
      entries = [];
    }

    const backend = this.backend;
    const target = this.startedTarget;
    if (!backend || !target || !backend.canListSessions()) return entries;

    try {
      const cwd = await this.editor.resolveSessionCwd(this.projectRoot);
      const listed = await backend.listSessions(cwd);
      return mergeProjectSessions(
        entries,
        listed.map((session) => ({
          id: session.sessionId,
          title: session.title || session.sessionId,
          agentId: target.id,
          model: "",
          cwd: session.cwd || cwd,
          stored: false,
          createdAt: 0,
          updatedAt: parseSessionTimestamp(session.updatedAt),
          messageCount: 0,
        })),
      );
    } catch {
      // Listing through the agent is best effort; the stored list still works.
      return entries;
    }
  }

  async deleteSession(
    id: string,
    cwd?: string,
  ): Promise<{ deletedActive: boolean }> {
    if (this.running || this.switching) {
      throw new Error("The agent is already responding.");
    }

    this.switching = true;
    try {
      const deletedActive = id === this.sessionId;
      const backend = this.backend;

      // Prefer the connected backend when it can delete, so remote state
      // (e.g. an archived Cursor agent) is cleaned up as well.
      if (backend && this.canDeleteSession()) {
        const scopedCwd = cwd ?? (deletedActive ? backend.sessionCwd : null);
        if (scopedCwd) {
          try {
            await this.assertSessionCwdAllowed(scopedCwd, "delete");
            const result = await backend.deleteSession(id, scopedCwd);
            this.refreshSessionList();
            return result;
          } catch {
            // Fall through: a stored session must still be removable even
            // when the backend refuses (e.g. an unreachable remote).
          }
        }
      }

      // No backend, or the backend failed: delete the stored copy directly.
      const deleted = await deleteStoredSession(
        this.fileTreeManager.getStorageDir(),
        id,
      );
      if (!deleted) {
        throw new Error(`Session "${id}" was not found.`);
      }
      this.refreshSessionList();
      return { deletedActive };
    } finally {
      this.switching = false;
    }
  }

  async newSession(): Promise<void> {
    if (this.running || this.switching) {
      throw new Error("The agent is already responding.");
    }
    if (!this.backend) {
      throw new Error("Agent is not connected.");
    }
    this.switching = true;
    try {
      const cwd = await this.editor.resolveSessionCwd(
        this.backend.sessionCwd ?? this.projectRoot,
      );
      await this.backend.newSession(cwd);
      const modelId = this.backend.currentModel?.() ?? this.currentModel;
      this.rememberSessionModel(modelId);
      this.switching = false;
      this.emit({ type: "ready", source: "new", modelId });
      this.refreshSessionList();
    } finally {
      this.switching = false;
    }
  }

  activateCachedSession(id: string): string | null {
    if (!this.backend) return null;
    const activationResult = this.backend.activateCachedSession(id);
    const modelId =
      typeof activationResult === "string"
        ? activationResult
        : this.backend.currentModel?.() ?? this.currentModel;
    this.rememberSessionModel(modelId);
    this.emit({ type: "ready", source: "load", modelId });
    this.refreshSessionList();
    return modelId;
  }

  async loadSession(id: string, cwd?: string): Promise<string | null> {
    if (this.running || this.switching) {
      throw new Error("The agent is already responding.");
    }
    if (!this.backend) {
      throw new Error("Agent is not connected.");
    }
    if (!this.canLoadSession()) {
      throw new Error("The agent does not support loading sessions.");
    }

    this.switching = true;
    try {
      const scopedCwd =
        cwd ?? (await this.editor.resolveSessionCwd(this.projectRoot));
      await this.assertSessionCwdAllowed(scopedCwd, "load");
      const loadResult = await this.backend.loadSession(id, scopedCwd);
      const modelId =
        typeof loadResult === "string"
          ? loadResult
          : this.backend.currentModel?.() ?? this.currentModel;
      this.rememberSessionModel(modelId);
      this.switching = false;
      this.emit({ type: "ready", source: "load", modelId });
      this.refreshSessionList();
      return modelId;
    } finally {
      this.switching = false;
    }
  }

  refreshSessionList(): void {
    if (!this.canListSessions()) return;
    this.listSessions().catch((error) => {
      console.error("[pulsar-assistant] session/list failed", error);
    });
  }

  async listSessions(): Promise<void> {
    if (!this.backend || !this.canListSessions()) return;
    const generation = ++this.sessionListGeneration;
    const cwd = this.backend.sessionCwd ?? this.projectRoot;
    const sessions = await this.backend.listSessions(cwd);
    if (generation !== this.sessionListGeneration) return;
    this.emit({ type: "session-list", sessions });
  }

  getSessionMessages(sessionId?: string): StoredContextMessage[] {
    return this.backend?.getSessionMessages?.() ?? [];
  }

  async compactContext(
    sessionId?: string,
  ): Promise<{ compactedCount: number; deferred?: boolean }> {
    if (this.backend?.compactContext) {
      return this.backend.compactContext();
    }
    return { compactedCount: 0 };
  }

  async deleteContextItem(itemId: string): Promise<boolean> {
    if (this.backend?.deleteContextItem) {
      return await this.backend.deleteContextItem(itemId);
    }
    return false;
  }

  dispose(): void {
    this.fileTreeManager.dispose();
    this.cancel();
    this.teardownBackend();
    this.listeners.clear();
  }
}
