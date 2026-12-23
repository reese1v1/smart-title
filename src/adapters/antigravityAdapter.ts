import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AdapterStatus, ConversationSnapshot, Logger, RunState } from '../types';
import { TEMP_PROMPT_MARKER, TEMP_TITLE_MARKER, TEMP_TITLE_TAG } from '../summarizer/antigravityLsProvider';
import {
  computeContentHash,
  deriveTitleFromText,
  isTempTranscript,
  parseTranscriptTurns,
  type ConversationAdapter,
  type ConversationChangeEvent,
} from './conversationAdapter';

interface LsConversation {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    parentConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    tags?: string[];
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

interface LsListResponse {
  conversations?: LsConversation[];
  nextPageToken?: string;
}

export interface AntigravityAdapterOptions {
  getLsAddress: () => string | undefined;
  getLsCsrfToken: () => Promise<string | undefined>;
  getBrainDir: () => string;
  getPollIntervalMs: () => number;
  getSyncToNativeTitle: () => boolean;
  logger: Logger;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AntigravityAdapter implements ConversationAdapter {
  private readonly listeners = new Set<(event: ConversationChangeEvent) => void>();
  private readonly lastRunStates = new Map<string, RunState>();
  private readonly lastHashes = new Map<string, string>();
  private pollTimer?: NodeJS.Timeout;
  private watcher?: fs.FSWatcher;
  private watchDebounce?: NodeJS.Timeout;
  private status: AdapterStatus = {
    mode: 'disconnected',
    lsConnected: false,
    detail: '尚未初始化',
  };
  private disposed = false;

  constructor(private readonly options: AntigravityAdapterOptions) {}

  getStatus(): AdapterStatus {
    return this.status;
  }

  onDidChange(listener: (event: ConversationChangeEvent) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  start(): void {
    this.stopTimers();
    this.startPolling();
    this.startWatchingBrainDir();
  }

  refreshConfig(): void {
    if (this.disposed) {
      return;
    }
    this.stopTimers();
    this.startPolling();
    this.startWatchingBrainDir();
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimers();
    this.listeners.clear();
  }

  private stopTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = undefined;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
  }

  private emit(event: ConversationChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private resolveBrainDir(): string {
    const configured = this.options.getBrainDir().trim();
    if (configured) {
      return configured;
    }
    return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  }

  private resolveLsAddress(): string | undefined {
    const configured = this.options.getLsAddress()?.trim();
    const raw = configured || process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    if (!raw) {
      return undefined;
    }
    return raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  private async resolveLsCredentials(): Promise<{ address: string; token: string } | undefined> {
    const address = this.resolveLsAddress();
    const secretToken = await this.options.getLsCsrfToken();
    const token = secretToken?.trim() || process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!address || !token) {
      return undefined;
    }
    return { address, token };
  }

  private startPolling(): void {
    const intervalMs = Math.max(2000, this.options.getPollIntervalMs());
    this.pollTimer = setInterval(() => {
      void this.pollForChanges();
    }, intervalMs);
  }

  private startWatchingBrainDir(): void {
    const brainDir = this.resolveBrainDir();
    try {
      if (!fs.existsSync(brainDir)) {
        return;
      }
      this.watcher = fs.watch(brainDir, { recursive: true }, (_eventType, filename) => {
        if (!filename || !filename.endsWith('transcript.jsonl')) {
          return;
        }
        if (this.watchDebounce) {
          clearTimeout(this.watchDebounce);
        }
        this.watchDebounce = setTimeout(() => {
          const match = filename.split(path.sep)[0];
          const ids = match && UUID_PATTERN.test(match) ? [match] : undefined;
          this.emit({ reason: 'transcript', conversationIds: ids });
        }, 800);
      });
      this.watcher.on('error', (err) => {
        this.options.logger.warn(`brain 目录监听异常: ${err.message}`);
      });
    } catch (err) {
      this.options.logger.warn(`无法监听 brain 目录（将依赖轮询）: ${(err as Error).message}`);
    }
  }

  private async pollForChanges(): Promise<void> {
    if (this.disposed) {
      return;
    }
    try {
      const creds = await this.resolveLsCredentials();
      if (!creds) {
        this.emit({ reason: 'poll' });
        return;
      }
      const list = await this.callLs<LsListResponse>(creds, 'ListConversations', {
        pageSize: 50,
        includeArchived: false,
      });
      const conversations = (list.conversations ?? []).filter((conv) => !isTempSummaryConversation(conv));
      const idleTransitions: string[] = [];
      const changedIds: string[] = [];

      for (const conv of conversations) {
        const nextState = normalizeRunState(conv.state?.runState);
        const prevState = this.lastRunStates.get(conv.id);
        this.lastRunStates.set(conv.id, nextState);

        if (prevState === 'RUN_STATE_RUNNING' && nextState === 'RUN_STATE_IDLE') {
          idleTransitions.push(conv.id);
        }

        const hash = conv.state?.summary ?? '';
        const prevHash = this.lastHashes.get(conv.id);
        if (prevHash !== undefined && prevHash !== hash) {
          changedIds.push(conv.id);
        }
        this.lastHashes.set(conv.id, hash);
      }

      if (idleTransitions.length > 0) {
        this.options.logger.info(`检测到对话回合结束: ${idleTransitions.join(', ')}`);
        this.emit({ reason: 'run-state-idle', conversationIds: idleTransitions });
      } else {
        this.emit({ reason: 'poll', conversationIds: changedIds.length > 0 ? changedIds : undefined });
      }
    } catch (err) {
      this.options.logger.warn(`轮询 ConversationService 失败: ${(err as Error).message}`);
    }
  }

  async listConversations(contextWindowTurns: number): Promise<ConversationSnapshot[]> {
    const brainDir = this.resolveBrainDir();
    const creds = await this.resolveLsCredentials();

    if (creds) {
      try {
        const items = (await this.fetchAllFromLs(creds)).filter((conv) => !isTempSummaryConversation(conv));
        let transcriptHits = 0;
        const snapshots: ConversationSnapshot[] = items.map((conv) => {
          const parsed = this.readTranscript(brainDir, conv.id, contextWindowTurns);
          if (parsed && parsed.turnCount > 0) {
            transcriptHits++;
          }
          const summary = conv.state?.summary?.trim() || '';
          const firstUser = parsed?.firstUserMessage;
          const originalTitle = deriveTitleFromText(summary || firstUser || conv.annotations?.title || '新对话');
          const updateTimeMs = parseIsoTime(conv.state?.updateTime) ?? parsed?.lastTimestamp ?? parseIsoTime(conv.metadata?.createTime) ?? Date.now();
          const runState = normalizeRunState(conv.state?.runState);
          this.lastRunStates.set(conv.id, runState);

          return {
            conversationId: conv.id,
            originalTitle,
            nativeTitle: conv.annotations?.title?.trim() || undefined,
            projectId: conv.metadata?.projectId,
            pinned: conv.annotations?.pinned,
            archived: conv.annotations?.archived,
            runState,
            lastUpdatedAt: updateTimeMs,
            contentHash: computeContentHash(parsed?.turns ?? [], summary || firstUser || originalTitle, parsed?.turnCount ?? 0),
            firstUserMessage: firstUser ?? (summary || undefined),
            recentTurns: parsed?.turns ?? [],
            turnCount: parsed?.turnCount ?? (summary ? 1 : 0),
            source: 'ls',
          };
        });

        snapshots.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
        this.status = {
          mode: transcriptHits > 0 ? 'ls+transcript' : 'ls-only',
          lsConnected: true,
          lsAddress: creds.address,
          detail: transcriptHits > 0
            ? `已连接 ConversationService (${creds.address})，可读取 transcript 增量内容`
            : `已连接 ConversationService (${creds.address})，仅元数据模式`,
        };
        return snapshots;
      } catch (err) {
        this.options.logger.warn(`ConversationService 不可用，降级为本地 transcript 扫描: ${(err as Error).message}`);
      }
    }

    const fallback = this.scanBrainDir(brainDir, contextWindowTurns);
    this.status = {
      mode: fallback.length > 0 ? 'transcript-only' : 'disconnected',
      lsConnected: false,
      lsAddress: creds?.address,
      detail: fallback.length > 0
        ? `离线 transcript 模式 (${brainDir})`
        : '未连接 ConversationService，且未在 brain 目录检测到可读对话记录',
    };
    return fallback;
  }

  async updateNativeTitle(conversationId: string, title: string): Promise<boolean> {
    if (!this.options.getSyncToNativeTitle()) {
      return false;
    }
    const creds = await this.resolveLsCredentials();
    if (!creds) {
      return false;
    }
    try {
      await this.callLs(creds, 'UpdateConversation', {
        conversationId,
        annotations: { title },
      });
      this.options.logger.info(`已同步原生标题 [${conversationId.slice(0, 8)}] -> "${title}"`);
      return true;
    } catch (err) {
      this.options.logger.warn(`同步原生标题失败 [${conversationId.slice(0, 8)}]: ${(err as Error).message}`);
      return false;
    }
  }

  private async fetchAllFromLs(creds: { address: string; token: string }): Promise<LsConversation[]> {
    const all: LsConversation[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 4; page++) {
      const payload: Record<string, unknown> = { pageSize: 50, includeArchived: false };
      if (pageToken) {
        payload.pageToken = pageToken;
      }
      const res = await this.callLs<LsListResponse>(creds, 'ListConversations', payload);
      if (res.conversations?.length) {
        all.push(...res.conversations);
      }
      if (!res.nextPageToken) {
        break;
      }
      pageToken = res.nextPageToken;
    }
    return all;
  }

  private async callLs<T = unknown>(
    creds: { address: string; token: string },
    method: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`http://${creds.address}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': creds.token,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private readTranscript(brainDir: string, conversationId: string, contextWindowTurns: number) {
    const filePath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(filePath)) {
        return undefined;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      return parseTranscriptTurns(raw, contextWindowTurns);
    } catch {
      return undefined;
    }
  }

  private scanBrainDir(brainDir: string, contextWindowTurns: number): ConversationSnapshot[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const snapshots: ConversationSnapshot[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) {
        continue;
      }
      const filePath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const stat = fs.statSync(filePath);
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = parseTranscriptTurns(raw, contextWindowTurns);
        if (parsed.turnCount === 0) {
          continue;
        }
        if (isTempTranscript(raw, TEMP_PROMPT_MARKER)) {
          continue;
        }
        const originalTitle = deriveTitleFromText(parsed.firstUserMessage || '新对话');
        snapshots.push({
          conversationId: entry.name,
          originalTitle,
          runState: 'RUN_STATE_IDLE',
          lastUpdatedAt: parsed.lastTimestamp ?? stat.mtimeMs,
          contentHash: computeContentHash(parsed.turns, parsed.firstUserMessage || originalTitle, parsed.turnCount),
          firstUserMessage: parsed.firstUserMessage,
          recentTurns: parsed.turns,
          turnCount: parsed.turnCount,
          source: 'transcript',
        });
      } catch {
        continue;
      }
    }

    snapshots.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
    return snapshots;
  }
}

function isTempSummaryConversation(conv: LsConversation): boolean {
  if (conv.annotations?.title === TEMP_TITLE_MARKER) {
    return true;
  }
  if (conv.metadata?.tags?.includes(TEMP_TITLE_TAG) || conv.annotations?.tags?.includes(TEMP_TITLE_TAG)) {
    return true;
  }
  return false;
}

function normalizeRunState(raw?: string): RunState {
  if (raw === 'RUN_STATE_IDLE' || raw === 'RUN_STATE_RUNNING' || raw === 'RUN_STATE_CANCELLING') {
    return raw;
  }
  return 'UNKNOWN';
}

function parseIsoTime(raw?: string): number | undefined {
  if (!raw) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}
