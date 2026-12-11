import * as path from "path";
import {
  DEFAULT_PROJECT_SKIP_DIRS,
  ProjectFileTree,
  toPosixPath,
} from "../file-btree";
import { toProjectRelativePath } from "../paths";
import {
  getProjectStorageDir,
  getProjectTreePath,
} from "../session-storage";
import type { EditorBackend, FileChangeEvent } from "../editor";

export class ProjectFileTreeManager {
  private fileTree: ProjectFileTree;
  private fileTreeSubscription: { dispose: () => void } | null = null;
  private pendingFileTreeUpdates = new Set<string>();
  private fileTreeBatchTimer: NodeJS.Timeout | null = null;
  private fileTreeSaveTimer: NodeJS.Timeout | null = null;
  private initPromise: Promise<void>;

  constructor(
    private readonly projectRoot: string,
    private readonly editor: EditorBackend,
  ) {
    this.fileTree = new ProjectFileTree(this.projectRoot);
    this.initPromise = this.initFileTree();
    this.subscribeToFileEvents();
  }

  getFileTree(): ProjectFileTree {
    return this.fileTree;
  }

  async ensureInitialized(): Promise<ProjectFileTree> {
    try {
      await this.initPromise;
    } catch {
      // ignore
    }
    return this.fileTree;
  }

  getStorageDir(): string {
    const configDir = this.editor.getConfigDirPath();
    return getProjectStorageDir(configDir, this.projectRoot);
  }

  private treeFilePath(): string {
    return getProjectTreePath(this.getStorageDir());
  }

  private async initFileTree(): Promise<void> {
    const treePath = this.treeFilePath();
    let loaded: ProjectFileTree | null = null;
    try {
      loaded = await ProjectFileTree.loadFromFile(treePath);
      if (loaded && loaded.size > 0) {
        this.fileTree = loaded;
      }
    } catch (err) {
      console.warn("[pulsar-assistant] failed to load tree.json, rescanning", err);
    }

    if (!loaded || this.fileTree.size === 0) {
      try {
        await this.fileTree.scanProject();
        await this.fileTree.saveToFile(treePath);
      } catch (err) {
        console.warn("[pulsar-assistant] background file tree scan failed", err);
      }
    } else {
      // If loaded from disk, schedule a background rescan to catch any outside changes
      setTimeout(() => {
        void this.fileTree
          .scanProject()
          .then(() => this.fileTree.saveToFile(treePath))
          .catch(() => {});
      }, 1500);
    }
  }

  private isPathInProject(targetPath: string): boolean {
    const rel = path.relative(this.projectRoot, targetPath);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  private isPathIgnored(targetPath: string): boolean {
    const rel = toPosixPath(path.relative(this.projectRoot, targetPath));
    const segments = rel.split("/");
    for (const seg of segments) {
      if (DEFAULT_PROJECT_SKIP_DIRS.has(seg)) return true;
    }
    return false;
  }

  private subscribeToFileEvents(): void {
    const sub = this.editor.onDidChangeFiles((events: FileChangeEvent[]) => {
      this.handleFileEvents(events);
    });
    if (sub) {
      this.fileTreeSubscription = sub;
    }
  }

  private handleFileEvents(events: FileChangeEvent[]): void {
    let hasProjectChanges = false;
    for (const event of events) {
      if (
        event.oldPath &&
        this.isPathInProject(event.oldPath) &&
        !this.isPathIgnored(event.oldPath)
      ) {
        this.pendingFileTreeUpdates.add(event.oldPath);
        hasProjectChanges = true;
      }
      if (
        event.path &&
        this.isPathInProject(event.path) &&
        !this.isPathIgnored(event.path)
      ) {
        this.pendingFileTreeUpdates.add(event.path);
        hasProjectChanges = true;
      }
    }
    if (hasProjectChanges) {
      this.scheduleBatchTreeUpdates();
    }
  }

  private scheduleBatchTreeUpdates(): void {
    if (this.fileTreeBatchTimer) {
      clearTimeout(this.fileTreeBatchTimer);
    }
    this.fileTreeBatchTimer = setTimeout(() => {
      this.fileTreeBatchTimer = null;
      void this.processBatchTreeUpdates();
    }, 1500);
  }

  private async processBatchTreeUpdates(): Promise<void> {
    const updates = Array.from(this.pendingFileTreeUpdates);
    this.pendingFileTreeUpdates.clear();

    for (const filePath of updates) {
      await this.fileTree.updatePath(filePath);
    }

    this.scheduleTreeSave();
  }

  private scheduleTreeSave(): void {
    if (this.fileTreeSaveTimer) {
      clearTimeout(this.fileTreeSaveTimer);
    }
    this.fileTreeSaveTimer = setTimeout(() => {
      this.fileTreeSaveTimer = null;
      void this.fileTree.saveToFile(this.treeFilePath());
    }, 5000);
  }

  async notifyPathModified(filePath: string): Promise<void> {
    await this.fileTree.updatePath(filePath);
    this.scheduleTreeSave();
  }

  /**
   * Records a tool read against the file statistics and schedules a save.
   * Returns the new read count (0 when the file is not indexed).
   */
  async recordFileRead(filePath: string): Promise<number> {
    await this.ensureInitialized();
    let rel: string;
    try {
      rel = toProjectRelativePath(this.projectRoot, filePath);
    } catch {
      return 0;
    }
    let count = this.fileTree.incrementReadCount(rel);
    if (count === 0) {
      // File may have been created after the initial scan; index it on demand.
      await this.fileTree.updatePath(filePath);
      count = this.fileTree.incrementReadCount(rel);
    }
    if (count > 0) {
      this.scheduleTreeSave();
    }
    return count;
  }

  /** Resets the read counter for a single file and schedules a save. */
  async resetReadCount(filePath: string): Promise<void> {
    await this.ensureInitialized();
    let rel: string;
    try {
      rel = toProjectRelativePath(this.projectRoot, filePath);
    } catch {
      return;
    }
    if (this.fileTree.resetReadCount(rel)) {
      this.scheduleTreeSave();
    }
  }

  /** Resets read counters for every indexed file and schedules a save. */
  async resetAllReadCounts(): Promise<void> {
    await this.ensureInitialized();
    this.fileTree.resetAllReadCounts();
    this.scheduleTreeSave();
  }

  dispose(): void {
    if (this.fileTreeSubscription) {
      this.fileTreeSubscription.dispose();
      this.fileTreeSubscription = null;
    }
    if (this.fileTreeBatchTimer) {
      clearTimeout(this.fileTreeBatchTimer);
      this.fileTreeBatchTimer = null;
    }
    if (this.fileTreeSaveTimer) {
      clearTimeout(this.fileTreeSaveTimer);
      this.fileTreeSaveTimer = null;
    }
  }
}
