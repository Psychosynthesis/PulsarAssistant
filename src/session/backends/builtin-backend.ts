import * as acp from "@agentclientprotocol/sdk";
import type { OpenaiLaunchTarget } from "../../agent-config";
import { BuiltinAgent } from "../../builtin/agent";
import type { BuiltinHost } from "../../builtin/tools";
import { CFG_PROJECTS, resolveProjectPolicy } from "../../project-policy";
import type { EditorBackend } from "../../editor";
import type { ProjectFileTreeManager } from "../file-tree-manager";
import type { AgentEvent } from "../types";
import { CLIENT_INFO, PROTOCOL_VERSION } from "../../constants";
import type { AgentBackend, BackendInitResult, PinnedFilesStore } from "./backend";
import type { StoredContextMessage } from "../../session-storage";
import { createProxyFetch } from "../../proxy-fetch";

export class BuiltinBackend implements AgentBackend {
  private builtin: BuiltinAgent | null = null;
  sessionId: string | null = null;
  sessionCwd: string | null = null;
  private loadedSessionIds = new Set<string>();
  private permissionResolvers = new Set<
    (outcome: acp.RequestPermissionResponse) => void
  >();

  constructor(
    public target: OpenaiLaunchTarget,
    private readonly projectRoot: string,
    private readonly editor: EditorBackend,
    private readonly fileTreeManager: ProjectFileTreeManager,
    private readonly emit: (event: AgentEvent) => void,
    private readonly pinnedStore?: PinnedFilesStore,
    private readonly resolveProxyUrl?: () => string | null | undefined,
    private readonly resolveTimeoutMs?: () => number | null | undefined,
  ) {}

  async start(cwd: string): Promise<BackendInitResult> {
    const builtin = new BuiltinAgent(
      this.builtinHost(),
      this.target,
      () =>
        resolveProjectPolicy(
          this.projectRoot,
          this.editor.getProjectConfig(CFG_PROJECTS),
        ),
      this.fileTreeManager.getStorageDir(),
      () => this.fileTreeManager.getFileTree(),
      () =>
        this.editor.getProjectConfig<boolean>("pulsar-assistant.includeReasoning") !==
        false,
      this.resolveProxyUrl
        ? createProxyFetch(this.resolveProxyUrl, this.resolveTimeoutMs)
        : undefined,
    );
    this.builtin = builtin;

    const init = builtin.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: CLIENT_INFO,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    });

    this.emit({
      type: "initialized",
      info: init.agentInfo ?? null,
      capabilities: init.agentCapabilities ?? null,
      supportsImages: false,
    });

    // Sessions already stored for the project are left for the user to pick
    // from the sessions list; a new one is created only when there is none.
    const storedSessions = await builtin.listSessions();
    if (storedSessions.length === 0) {
      const session = await builtin.newSession({ cwd, mcpServers: [] });
      this.sessionId = session.sessionId;
      this.sessionCwd = cwd;
      this.loadedSessionIds.add(session.sessionId);
    }

    return {
      sessionId: this.sessionId,
      cwd: this.sessionCwd ?? cwd,
      configOptions: null,
    };
  }

  setModel(model: string): void {
    this.target = { ...this.target, model };
    if (this.builtin) {
      this.builtin.setModel(model, this.sessionId ?? undefined);
    }
  }

  supportsImages(): boolean {
    return false;
  }

  supportsEmbeddedContext(): boolean {
    return false;
  }

  canListSessions(): boolean {
    return true;
  }

  canLoadSession(): boolean {
    return true;
  }

  canSetModel(): boolean {
    return true;
  }

  canDeleteSession(): boolean {
    return true;
  }

  isSessionLoaded(id: string): boolean {
    return this.loadedSessionIds.has(id);
  }

  activateCachedSession(id: string): string | null {
    this.sessionId = id;
    const model = this.builtin?.getSessionModel(id) ?? null;
    if (model) {
      this.target = { ...this.target, model };
      this.builtin?.setModel(model);
    }
    this.sessionCwd = this.builtin?.getSessionCwd(id) ?? this.sessionCwd;
    return model;
  }

  currentModel(): string | null {
    if (!this.builtin || !this.sessionId) return this.target.model;
    return this.builtin.getSessionModel(this.sessionId) ?? this.target.model;
  }

  currentSessionConfigOptions(): acp.SessionConfigOption[] | null {
    return null;
  }

  currentAvailableCommands(): acp.AvailableCommand[] {
    return [];
  }

  async setConfigOption(): Promise<void> {
    throw new Error("API agents do not have ACP session config options.");
  }

  async prompt(
    prompt: acp.ContentBlock[],
    userMessageId?: string,
  ): Promise<acp.PromptResponse> {
    if (!this.builtin || !this.sessionId) {
      throw new Error("Agent session is not ready.");
    }
    return this.builtin.prompt({
      sessionId: this.sessionId,
      prompt,
      messageId: userMessageId,
    } as acp.PromptRequest & { messageId?: string });
  }

  cancel(): void {
    if (this.builtin && this.sessionId) {
      try {
        void this.builtin.cancel({ sessionId: this.sessionId });
      } catch {}
    }
    this.cancelPendingPermissions();
  }

  async newSession(cwd: string): Promise<acp.NewSessionResponse> {
    if (!this.builtin) {
      throw new Error("Agent is not connected.");
    }
    const session = await this.builtin.newSession({ cwd, mcpServers: [] });
    this.sessionId = session.sessionId;
    this.sessionCwd = cwd;
    this.loadedSessionIds.add(session.sessionId);
    return session;
  }

  async loadSession(id: string, cwd: string): Promise<string | null> {
    if (!this.builtin) {
      throw new Error("Agent is not connected.");
    }

    // Leave the current selection untouched until the requested session has
    // loaded successfully. This lets the UI keep its previous conversation on
    // failure without leaving the backend pointed at a different session.
    await this.builtin.loadSession(id);
    const model = this.builtin.getSessionModel(id);
    this.sessionId = id;
    this.sessionCwd = this.builtin.getSessionCwd(id) ?? cwd;
    if (model) {
      this.target = { ...this.target, model };
      this.builtin.setModel(model);
    }
    this.loadedSessionIds.add(id);
    return model;
  }

  async deleteSession(
    id: string,
    cwd: string,
  ): Promise<{ deletedActive: boolean }> {
    if (!this.builtin) {
      throw new Error("Agent is not connected.");
    }
    const deletedActive = id === this.sessionId;
    await this.builtin.deleteSession(id);
    this.loadedSessionIds.delete(id);
    if (deletedActive) {
      this.sessionId = null;
    }
    return { deletedActive };
  }

  async listSessions(cwd: string): Promise<acp.SessionInfo[]> {
    if (!this.builtin) return [];
    const summaries = await this.builtin.listSessions();
    return summaries.map((s) => ({
      sessionId: s.id,
      cwd: s.projectRoot,
      title: s.title,
      updatedAt: new Date(s.updatedAt).toISOString(),
    }));
  }

  getSessionMessages(): StoredContextMessage[] {
    if (!this.builtin || !this.sessionId) return [];
    return this.builtin.getSessionMessages(this.sessionId);
  }

  async compactContext(
    sessionId?: string,
  ): Promise<{ compactedCount: number; deferred?: boolean }> {
    const id = sessionId ?? this.sessionId;
    if (!this.builtin || !id) return { compactedCount: 0 };
    return this.builtin.compactContext(id);
  }

  async compactPinnedFileMessages(filePath: string): Promise<number> {
    if (!this.builtin || !this.sessionId) return 0;
    return this.builtin.compactPinnedFileMessages(this.sessionId, filePath);
  }

  async deleteContextItem(itemId: string): Promise<boolean> {
    if (!this.builtin || !this.sessionId) return false;
    return await this.builtin.deleteContextItem(this.sessionId, itemId);
  }

  dispose(): void {
    this.cancelPendingPermissions();
    this.builtin = null;
    this.sessionId = null;
    this.sessionCwd = null;
    this.loadedSessionIds.clear();
  }

  private builtinHost(): BuiltinHost {
    return {
      sessionUpdate: async (params) => {
        this.emit({
          type: "update",
          sessionId: params.sessionId,
          update: params.update,
        });
      },
      requestPermission: async (params) => {
        return new Promise<acp.RequestPermissionResponse>((resolve) => {
          this.permissionResolvers.add(resolve);
          this.emit({
            type: "permission",
            params,
            respond: (outcome: acp.RequestPermissionResponse) => {
              this.permissionResolvers.delete(resolve);
              resolve(outcome);
            },
          });
        });
      },
      readTextFile: async (params) => {
        return this.editor.readTextFile(params.path, {
          line: params.line,
          limit: params.limit,
        });
      },
      writeTextFile: async (params) => {
        await this.editor.writeTextFile(params.path, params.content);
        await this.fileTreeManager.notifyPathModified(params.path);
        this.emit({ type: "file-written", path: params.path });
      },
      moveTextFile: async (params) => {
        await this.editor.moveTextFile(params.sourcePath, params.destinationPath);
        await this.fileTreeManager.notifyPathModified(params.sourcePath);
        await this.fileTreeManager.notifyPathModified(params.destinationPath);
        this.emit({ type: "file-written", path: params.destinationPath });
      },
      getPinnedFiles: () => this.pinnedStore?.getPinnedFiles() ?? [],
      pinFile: async (path: string) => {
        return (await this.pinnedStore?.pinFile(path)) ?? false;
      },
      unpinFile: async (path: string) => {
        return (await this.pinnedStore?.unpinFile(path)) ?? false;
      },
      recordFileRead: async (path: string) => {
        await this.pinnedStore?.recordFileRead(path);
      },
      onStatusNote: (note: string) => {
        this.emit({ type: "status-note", text: note });
      },
      onThought: (thought: string) => {
        this.emit({ type: "thought", text: thought });
      },
      onConnectionStatus: (status, attempt) => {
        this.emit({ type: "connection-status", status, attempt });
      },
    };
  }

  private cancelPendingPermissions(): void {
    for (const resolve of this.permissionResolvers) {
      resolve({ outcome: { outcome: "cancelled" } });
    }
    this.permissionResolvers.clear();
  }
}
