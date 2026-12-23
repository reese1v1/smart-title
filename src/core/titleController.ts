import type { ConversationAdapter } from '../adapters/conversationAdapter';
import type { SummarizerProvider } from '../summarizer/provider';
import type { ConversationMeta, ConversationSnapshot, Logger } from '../types';

export interface TitleControllerConfig {
  autoSummarize: boolean;
  autoSummarizeSkipReason?: string;
  autoLockOnManualRename: boolean;
  debounceMs: number;
  maxTitleLength: number;
  includeStatusPrefix: boolean;
  customStageIcons?: Record<string, string>;
  summaryPrompt: string;
  contextWindowTurns: number;
  temperature: number;
  maxTokens: number;
  requestTimeoutMs: number;
}

export interface MetadataStoreLike {
  load(force?: boolean): Promise<void>;
  get(conversationId: string): ConversationMeta | undefined;
  getAll(): ConversationMeta[];
  set(meta: ConversationMeta): Promise<void>;
  update(
    conversationId: string,
    updater: (current: ConversationMeta | undefined) => ConversationMeta | undefined,
  ): Promise<ConversationMeta | undefined>;
}

export interface ConversationViewItem {
  snapshot: ConversationSnapshot;
  meta: ConversationMeta;
  displayTitle: string;
  isSummarizing: boolean;
}

export interface TitleControllerOptions {
  adapter: ConversationAdapter;
  store: MetadataStoreLike;
  getConfig: () => TitleControllerConfig;
  getProvider: () => SummarizerProvider | undefined;
  logger: Logger;
  redact?: (text: string) => string;
  concurrency?: number;
}

interface QueuedTask {
  conversationId: string;
  snapshot: ConversationSnapshot;
  force: boolean;
  allowWhileLocked: boolean;
  reason: string;
  epochAtEnqueue: number;
  generation: number;
}

export function resolveTitle(meta: Pick<ConversationMeta, 'customTitle' | 'aiTitle' | 'originalTitle'>): string {
  const custom = meta.customTitle?.trim();
  if (custom) {
    return custom;
  }
  const ai = meta.aiTitle?.trim();
  if (ai) {
    return ai;
  }
  return meta.originalTitle;
}

export class TitleController {
  private readonly snapshots = new Map<string, ConversationSnapshot>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingQueue = new Map<string, QueuedTask>();
  private readonly inFlight = new Map<string, { generation: number; controller: AbortController }>();
  private readonly mutationEpochs = new Map<string, number>();
  private readonly taskGenerations = new Map<string, number>();
  private readonly summarizingIds = new Set<string>();
  private readonly changeListeners = new Set<() => void>();
  private readonly concurrency: number;
  private activeCount = 0;
  private disposed = false;

  constructor(private readonly options: TitleControllerOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? 2);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.changeListeners.add(listener);
    return { dispose: () => this.changeListeners.delete(listener) };
  }

  private notify(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }

  getItems(): ConversationViewItem[] {
    const items: ConversationViewItem[] = [];
    for (const snapshot of this.snapshots.values()) {
      const meta = this.options.store.get(snapshot.conversationId) ?? {
        conversationId: snapshot.conversationId,
        originalTitle: snapshot.originalTitle,
        isLocked: false,
        lastUpdatedAt: snapshot.lastUpdatedAt,
      };
      items.push({
        snapshot,
        meta,
        displayTitle: resolveTitle(meta),
        isSummarizing: this.summarizingIds.has(snapshot.conversationId),
      });
    }
    items.sort((a, b) => {
      if (Boolean(a.snapshot.pinned) !== Boolean(b.snapshot.pinned)) {
        return a.snapshot.pinned ? -1 : 1;
      }
      return b.meta.lastUpdatedAt - a.meta.lastUpdatedAt;
    });
    return items;
  }

  getItem(conversationId: string): ConversationViewItem | undefined {
    const snapshot = this.snapshots.get(conversationId);
    if (!snapshot) {
      return undefined;
    }
    const meta = this.options.store.get(conversationId) ?? {
      conversationId,
      originalTitle: snapshot.originalTitle,
      isLocked: false,
      lastUpdatedAt: snapshot.lastUpdatedAt,
    };
    return {
      snapshot,
      meta,
      displayTitle: resolveTitle(meta),
      isSummarizing: this.summarizingIds.has(conversationId),
    };
  }

  async refresh(reason: 'manual' | 'poll' | 'run-state-idle' | 'transcript' = 'manual', targetIds?: string[]): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.options.store.load();
    const config = this.options.getConfig();
    const list = await this.options.adapter.listConversations(config.contextWindowTurns);

    const seenIds = new Set<string>();
    const prevSnapshots = new Map(this.snapshots);

    for (const snapshot of list) {
      seenIds.add(snapshot.conversationId);
      const prev = prevSnapshots.get(snapshot.conversationId);
      this.snapshots.set(snapshot.conversationId, snapshot);

      const existing = this.options.store.get(snapshot.conversationId);
      if (!existing) {
        await this.options.store.set({
          conversationId: snapshot.conversationId,
          originalTitle: snapshot.originalTitle,
          isLocked: false,
          lastUpdatedAt: snapshot.lastUpdatedAt,
        });
      } else {
        const shouldUpdateOriginal =
          snapshot.originalTitle &&
          snapshot.originalTitle !== existing.aiTitle &&
          snapshot.originalTitle !== existing.customTitle &&
          snapshot.originalTitle !== existing.originalTitle;
        if (shouldUpdateOriginal || snapshot.lastUpdatedAt !== existing.lastUpdatedAt) {
          await this.options.store.update(snapshot.conversationId, (current) => {
            if (!current) {
              return undefined;
            }
            return {
              ...current,
              originalTitle: shouldUpdateOriginal ? snapshot.originalTitle : current.originalTitle,
              lastUpdatedAt: Math.max(current.lastUpdatedAt, snapshot.lastUpdatedAt),
            };
          });
        }
      }

      if (reason === 'run-state-idle' && targetIds?.includes(snapshot.conversationId)) {
        this.scheduleAutoSummarize(snapshot, { reason: 'run-state-idle', forceOnSameHash: snapshot.source === 'ls' && snapshot.recentTurns.length === 0 });
      } else if (reason === 'transcript' && (!targetIds || targetIds.includes(snapshot.conversationId))) {
        if (!prev || prev.contentHash !== snapshot.contentHash) {
          this.scheduleAutoSummarize(snapshot, { reason: 'transcript', forceOnSameHash: false });
        }
      } else if (reason === 'poll' && targetIds?.includes(snapshot.conversationId)) {
        this.scheduleAutoSummarize(snapshot, { reason: 'poll', forceOnSameHash: false });
      }
    }

    // Remove stale snapshots no longer returned by adapter.
    for (const existingId of [...this.snapshots.keys()]) {
      if (!seenIds.has(existingId)) {
        this.snapshots.delete(existingId);
      }
    }

    this.notify();
  }

  scheduleAutoSummarize(
    snapshot: ConversationSnapshot,
    opts: { reason: string; forceOnSameHash?: boolean },
  ): boolean {
    if (this.disposed) {
      return false;
    }
    const config = this.options.getConfig();
    if (!config.autoSummarize) {
      this.options.logger.info(
        `跳过自动总结 [${shortId(snapshot.conversationId)}]: ${config.autoSummarizeSkipReason || '全局自动总结已关闭'}`,
      );
      return false;
    }

    const meta = this.options.store.get(snapshot.conversationId);
    if (meta?.isLocked) {
      this.options.logger.info(`跳过自动总结 [${shortId(snapshot.conversationId)}]: 标题已锁定`);
      return false;
    }

    if (snapshot.runState === 'RUN_STATE_RUNNING') {
      this.options.logger.info(`延后自动总结 [${shortId(snapshot.conversationId)}]: 对话仍在运行中`);
      return false;
    }

    if (!opts.forceOnSameHash && meta?.lastSummarizedHash && meta.lastSummarizedHash === snapshot.contentHash) {
      this.options.logger.info(`跳过自动总结 [${shortId(snapshot.conversationId)}]: 内容哈希未变化 (${snapshot.contentHash})`);
      return false;
    }

    const existingTimer = this.debounceTimers.get(snapshot.conversationId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const delay = Math.max(0, config.debounceMs);
    this.options.logger.info(`防抖排队 [${shortId(snapshot.conversationId)}] (${opts.reason}, ${delay}ms)`);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(snapshot.conversationId);
      const latestSnapshot = this.snapshots.get(snapshot.conversationId) ?? snapshot;
      this.enqueue({
        conversationId: latestSnapshot.conversationId,
        snapshot: latestSnapshot,
        force: Boolean(opts.forceOnSameHash),
        allowWhileLocked: false,
        reason: opts.reason,
      });
    }, delay);

    this.debounceTimers.set(snapshot.conversationId, timer);
    return true;
  }

  async resummarizeNow(conversationId: string, opts: { allowWhileLocked?: boolean } = {}): Promise<void> {
    const snapshot = this.snapshots.get(conversationId);
    if (!snapshot) {
      throw new Error('未找到对应的对话快照');
    }
    const meta = this.options.store.get(conversationId);
    if (meta?.isLocked && !opts.allowWhileLocked) {
      this.options.logger.info(`拒绝强制总结 [${shortId(conversationId)}]: 标题已锁定且未确认覆盖`);
      return;
    }
    this.cancelPending(conversationId, false);
    this.enqueue({
      conversationId,
      snapshot,
      force: true,
      allowWhileLocked: Boolean(opts.allowWhileLocked),
      reason: 'manual',
    });
  }

  async rename(conversationId: string, newTitle: string): Promise<ConversationMeta | undefined> {
    const trimmed = newTitle.trim();
    const config = this.options.getConfig();
    this.bumpEpoch(conversationId);
    this.cancelPending(conversationId, true);

    const snapshot = this.snapshots.get(conversationId);
    const updated = await this.options.store.update(conversationId, (current) => {
      const base: ConversationMeta = current ?? {
        conversationId,
        originalTitle: snapshot?.originalTitle ?? '新对话',
        isLocked: false,
        lastUpdatedAt: snapshot?.lastUpdatedAt ?? Date.now(),
      };
      if (!trimmed) {
        return {
          ...base,
          customTitle: undefined,
        };
      }
      return {
        ...base,
        customTitle: trimmed,
        isLocked: config.autoLockOnManualRename ? true : base.isLocked,
      };
    });

    if (updated) {
      const displayTitle = resolveTitle(updated);
      this.options.logger.info(
        `手动重命名 [${shortId(conversationId)}] -> "${displayTitle}"${updated.isLocked ? ' (已自动锁定)' : ''}`,
      );
      await this.options.adapter.updateNativeTitle(conversationId, displayTitle);
      this.notify();
    }
    return updated;
  }

  async setLocked(conversationId: string, locked: boolean): Promise<ConversationMeta | undefined> {
    this.bumpEpoch(conversationId);
    if (locked) {
      this.cancelPending(conversationId, true);
    }

    const snapshot = this.snapshots.get(conversationId);
    const updated = await this.options.store.update(conversationId, (current) => {
      const base: ConversationMeta = current ?? {
        conversationId,
        originalTitle: snapshot?.originalTitle ?? '新对话',
        isLocked: false,
        lastUpdatedAt: snapshot?.lastUpdatedAt ?? Date.now(),
      };
      return {
        ...base,
        isLocked: locked,
      };
    });

    if (updated) {
      this.options.logger.info(`${locked ? '锁定' : '解锁'}标题 [${shortId(conversationId)}]`);
      this.notify();
    }
    return updated;
  }

  async restoreOriginal(conversationId: string): Promise<ConversationMeta | undefined> {
    this.bumpEpoch(conversationId);
    this.cancelPending(conversationId, true);

    const snapshot = this.snapshots.get(conversationId);
    const updated = await this.options.store.update(conversationId, (current) => {
      const base: ConversationMeta = current ?? {
        conversationId,
        originalTitle: snapshot?.originalTitle ?? '新对话',
        isLocked: false,
        lastUpdatedAt: snapshot?.lastUpdatedAt ?? Date.now(),
      };
      return {
        ...base,
        customTitle: undefined,
        aiTitle: undefined,
        lastSummarizedHash: undefined,
      };
    });

    if (updated) {
      this.options.logger.info(`恢复原始标题 [${shortId(conversationId)}] -> "${updated.originalTitle}"`);
      await this.options.adapter.updateNativeTitle(conversationId, updated.originalTitle);
      this.notify();
    }
    return updated;
  }

  /**
   * Resolves once queued and in-flight tasks finish. Useful for unit tests.
   */
  async waitForIdle(): Promise<void> {
    while (this.pendingQueue.size > 0 || this.activeCount > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingQueue.clear();
    for (const flight of this.inFlight.values()) {
      flight.controller.abort();
    }
    this.inFlight.clear();
    this.changeListeners.clear();
  }

  private bumpEpoch(conversationId: string): number {
    const next = (this.mutationEpochs.get(conversationId) ?? 0) + 1;
    this.mutationEpochs.set(conversationId, next);
    return next;
  }

  private cancelPending(conversationId: string, abortInFlight: boolean): void {
    const timer = this.debounceTimers.get(conversationId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(conversationId);
    }
    this.pendingQueue.delete(conversationId);
    if (abortInFlight) {
      const active = this.inFlight.get(conversationId);
      if (active) {
        active.controller.abort();
      }
    }
  }

  private enqueue(input: Omit<QueuedTask, 'epochAtEnqueue' | 'generation'>): void {
    if (this.disposed) {
      return;
    }
    const generation = (this.taskGenerations.get(input.conversationId) ?? 0) + 1;
    this.taskGenerations.set(input.conversationId, generation);

    const task: QueuedTask = {
      ...input,
      epochAtEnqueue: this.mutationEpochs.get(input.conversationId) ?? 0,
      generation,
    };

    // Coalesce: always keep only the newest task for a given conversationId.
    this.pendingQueue.set(input.conversationId, task);
    this.pump();
  }

  private pump(): void {
    while (!this.disposed && this.activeCount < this.concurrency && this.pendingQueue.size > 0) {
      const nextEntry = this.pendingQueue.entries().next();
      if (nextEntry.done) {
        break;
      }
      const [id, task] = nextEntry.value;
      if (this.inFlight.has(id)) {
        // Wait for current in-flight request for the same conversation to finish,
        // otherwise pick another conversation if available.
        const other = [...this.pendingQueue.entries()].find(([key]) => !this.inFlight.has(key));
        if (!other) {
          break;
        }
        this.pendingQueue.delete(other[0]);
        void this.runTask(other[1]);
        continue;
      }
      this.pendingQueue.delete(id);
      void this.runTask(task);
    }
  }

  private async runTask(task: QueuedTask): Promise<void> {
    const config = this.options.getConfig();
    const provider = this.options.getProvider();
    if (!provider) {
      this.options.logger.warn(`无法总结 [${shortId(task.conversationId)}]: 未找到可用的模型配置`);
      return;
    }

    const beforeMeta = this.options.store.get(task.conversationId);
    if (!task.allowWhileLocked && beforeMeta?.isLocked) {
      this.options.logger.info(`出队取消总结 [${shortId(task.conversationId)}]: 标题已锁定`);
      return;
    }
    if (!task.force && beforeMeta?.lastSummarizedHash === task.snapshot.contentHash) {
      this.options.logger.info(`出队跳过总结 [${shortId(task.conversationId)}]: 哈希未变化`);
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(task.conversationId, { generation: task.generation, controller });
    this.summarizingIds.add(task.conversationId);
    this.activeCount++;
    this.notify();

    try {
      const currentTitle = beforeMeta ? resolveTitle(beforeMeta) : task.snapshot.originalTitle;
      const isFirstTurn = !beforeMeta?.aiTitle && task.snapshot.turnCount <= 2;

      const result = await provider.summarize({
        conversationId: task.conversationId,
        currentTitle,
        originalTitle: beforeMeta?.originalTitle ?? task.snapshot.originalTitle,
        recentTurns:
          task.snapshot.recentTurns.length > 0
            ? task.snapshot.recentTurns
            : [{ role: 'user', text: task.snapshot.firstUserMessage ?? task.snapshot.originalTitle }],
        isFirstTurn,
        maxTitleLength: config.maxTitleLength,
        includeStatusPrefix: config.includeStatusPrefix,
        customStageIcons: config.customStageIcons,
        systemPrompt: config.summaryPrompt,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        timeoutMs: config.requestTimeoutMs,
        signal: controller.signal,
      });

      // Race protection checks before committing result.
      const currentEpoch = this.mutationEpochs.get(task.conversationId) ?? 0;
      const latestGeneration = this.taskGenerations.get(task.conversationId) ?? 0;
      const latestMeta = this.options.store.get(task.conversationId);

      if (currentEpoch !== task.epochAtEnqueue) {
        this.options.logger.info(`丢弃过期总结 [${shortId(task.conversationId)}]: 请求期间发生重命名/锁定变更`);
        return;
      }
      if (latestGeneration !== task.generation) {
        this.options.logger.info(`丢弃过期总结 [${shortId(task.conversationId)}]: 已有更新的总结任务`);
        return;
      }
      if (!task.allowWhileLocked && latestMeta?.isLocked) {
        this.options.logger.info(`丢弃总结结果 [${shortId(task.conversationId)}]: 标题已被锁定`);
        return;
      }
      if (!task.allowWhileLocked && latestMeta?.customTitle) {
        this.options.logger.info(`丢弃总结结果 [${shortId(task.conversationId)}]: 存在自定义标题`);
        return;
      }

      const updated = await this.options.store.update(task.conversationId, (current) => {
        const base: ConversationMeta = current ?? {
          conversationId: task.conversationId,
          originalTitle: task.snapshot.originalTitle,
          isLocked: false,
          lastUpdatedAt: task.snapshot.lastUpdatedAt,
        };
        return {
          ...base,
          aiTitle: result.title,
          customTitle: task.allowWhileLocked ? undefined : base.customTitle,
          lastSummarizedAt: Date.now(),
          lastSummarizedHash: task.snapshot.contentHash,
          lastSummaryModel: result.model,
        };
      });

      const usageText = result.usage?.totalTokens ? `, tokens=${result.usage.totalTokens}` : '';
      this.options.logger.info(
        `总结完成 [${shortId(task.conversationId)}] (${task.reason}, ${result.model}, ${result.durationMs}ms${usageText}) -> "${result.title}"`,
      );

      if (updated) {
        await this.options.adapter.updateNativeTitle(task.conversationId, resolveTitle(updated));
      }
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = this.options.redact ? this.options.redact(rawMessage) : rawMessage;
      this.options.logger.error(`总结失败 [${shortId(task.conversationId)}]: ${message}`);
    } finally {
      this.inFlight.delete(task.conversationId);
      this.summarizingIds.delete(task.conversationId);
      this.activeCount--;
      this.notify();
      this.pump();
    }
  }
}

function shortId(id: string): string {
  return id.slice(0, 8);
}
