import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  computeContentHash,
  isTempTranscript,
  parseTranscriptTurns,
  stripAntigravityTags,
  type ConversationAdapter,
} from '../src/adapters/conversationAdapter';
import {
  TitleController,
  resolveTitle,
  type MetadataStoreLike,
  type TitleControllerConfig,
} from '../src/core/titleController';
import {
  buildAgySummaryPrompt,
  formatAgyExecError,
  parseAgyModelsOutput,
} from '../src/summarizer/antigravityCliProvider';
import {
  AntigravityLsProvider,
  TEMP_PROMPT_MARKER,
  TEMP_TITLE_TAG,
  extractLatestAssistantReply,
} from '../src/summarizer/antigravityLsProvider';
import {
  STAGE_ICON_DEFS,
  buildSummaryMessages,
  formatModelBadge,
  inferStageFromText,
  sanitizeTitle,
  type SummarizerProvider,
} from '../src/summarizer/provider';
import type { ConversationMeta, ConversationSnapshot, Logger, SummaryRequest, SummaryResult } from '../src/types';

class MemoryStore implements MetadataStoreLike {
  private readonly items = new Map<string, ConversationMeta>();
  async load(): Promise<void> {}
  get(id: string): ConversationMeta | undefined {
    const item = this.items.get(id);
    return item ? { ...item } : undefined;
  }
  getAll(): ConversationMeta[] {
    return [...this.items.values()].map((item) => ({ ...item }));
  }
  async set(meta: ConversationMeta): Promise<void> {
    this.items.set(meta.conversationId, { ...meta });
  }
  async update(
    id: string,
    updater: (current: ConversationMeta | undefined) => ConversationMeta | undefined,
  ): Promise<ConversationMeta | undefined> {
    const next = updater(this.get(id));
    if (!next) {
      return undefined;
    }
    this.items.set(id, { ...next });
    return { ...next };
  }
}

class FakeAdapter implements ConversationAdapter {
  snapshots: ConversationSnapshot[] = [];
  nativeUpdates: Array<{ id: string; title: string }> = [];
  getStatus() {
    return { mode: 'ls+transcript' as const, lsConnected: true, detail: 'mock' };
  }
  async listConversations(): Promise<ConversationSnapshot[]> {
    return this.snapshots.map((s) => ({ ...s }));
  }
  async updateNativeTitle(id: string, title: string): Promise<boolean> {
    this.nativeUpdates.push({ id, title });
    return true;
  }
  onDidChange() {
    return { dispose() {} };
  }
  refreshConfig(): void {}
  start(): void {}
  dispose(): void {}
}

function makeLogger(): Logger & { logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    info: (m) => logs.push(`INFO:${m}`),
    warn: (m) => logs.push(`WARN:${m}`),
    error: (m) => logs.push(`ERROR:${m}`),
  };
}

function makeConfig(overrides: Partial<TitleControllerConfig> = {}): TitleControllerConfig {
  return {
    autoSummarize: true,
    autoLockOnManualRename: true,
    debounceMs: 10,
    maxTitleLength: 64,
    includeStatusPrefix: true,
    summaryPrompt: '测试 prompt',
    contextWindowTurns: 3,
    temperature: 0.2,
    maxTokens: 80,
    requestTimeoutMs: 5000,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  const turns = overrides.recentTurns ?? [
    { role: 'user', text: '帮我排查登录 401 报错' },
    { role: 'assistant', text: '定位到 token 过期刷新竞态，已修复' },
  ];
  return {
    conversationId: '11111111-1111-1111-1111-111111111111',
    originalTitle: '帮我排查登录 401 报错',
    runState: 'RUN_STATE_IDLE',
    lastUpdatedAt: 1000,
    recentTurns: turns,
    turnCount: turns.length,
    contentHash: overrides.contentHash ?? computeContentHash(turns, '帮我排查登录 401 报错'),
    source: 'ls',
    ...overrides,
  };
}

function makeController(
  adapter: FakeAdapter,
  store: MemoryStore,
  provider: SummarizerProvider,
  configOverrides: Partial<TitleControllerConfig> = {},
  concurrency = 2,
) {
  const logger = makeLogger();
  const controller = new TitleController({
    adapter,
    store,
    getConfig: () => makeConfig(configOverrides),
    getProvider: () => provider,
    logger,
    concurrency,
  });
  return { controller, logger };
}

test('sanitizeTitle enforces fixed stage icons, strips arbitrary emojis, and truncates by code points', () => {
  // Strips <think>, prefixes, markdown, quotes, arbitrary emojis, and applies fixed stage icon
  assert.equal(
    sanitizeTitle('<think>reasoning</think>\n标题：“🚀🔥 **登录鉴权 · 修复 401 报错**”\n多余第二行', 24, true),
    '🐛 登录鉴权 · 修复 401 报错',
  );
  // Explicit stage overrides text inference and never lets unauthorized emoji leak through
  assert.equal(
    sanitizeTitle('🎉 架构梳理 · 确定模块边界', 24, true, 'design'),
    '📐 架构梳理 · 确定模块边界',
  );
  // Chinese & English bracket tags map to fixed icons
  assert.equal(sanitizeTitle('[构思] 智能标题 · 交互想法', 24, true), '💡 智能标题 · 交互想法');
  assert.equal(sanitizeTitle('[verifying] API 回归测试', 24, true), '🧪 API 回归测试');
  assert.equal(sanitizeTitle('[进行中] 缓存层重构', 24, true), '💻 缓存层重构');
  assert.equal(sanitizeTitle('[已完成] 插件打包发布', 24, true), '✅ 插件打包发布');
  // includeStatusPrefix=false strips both arbitrary emojis and bracket tags
  assert.equal(
    sanitizeTitle('🚀 [design] Schema 设计 · 确认权限隔离', 24, false),
    'Schema 设计 · 确认权限隔离',
  );
  // Code-point safe truncation excludes the plugin icon prefix from the length budget
  const truncated = sanitizeTitle('[验证] 超长标题测试一二三四五六七八九十', 10, true);
  assert.equal(truncated, '🧪 超长标题测试一二三四');
  // Multi-code-point icon (⚙️ = U+2699 + U+FE0F) does not eat into body length budget
  const withGear = sanitizeTitle('[配置] holli-maas-integration · mq-probe路径已修正', 64, true);
  assert.equal(withGear, '⚙️ holli-maas-integration · mq-probe路径已修正');
  // Custom icon overrides default icon while still stripping unauthorized emojis
  assert.equal(
    sanitizeTitle('🚀 [design] 网关改造 · 评审', 24, true, undefined, { design: '🧭' }),
    '🧭 网关改造 · 评审',
  );
  // Restoring (omitting/clearing custom icon) falls back to plugin default icon
  assert.equal(
    sanitizeTitle('[design] 网关改造 · 评审', 24, true, undefined, {}),
    '📐 网关改造 · 评审',
  );
  // Fixed table completeness sanity check
  assert.equal(STAGE_ICON_DEFS.length, 10);
  assert.equal(inferStageFromText('只是日常随便聊聊'), 'chat');
});

test('queue coalesces repeated updates for the same conversationId', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  const seenHashes: string[] = [];
  let releaseFirst!: () => void;
  let firstCall = true;
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'mock-model',
    async summarize(req: SummaryRequest): Promise<SummaryResult> {
      seenHashes.push(req.recentTurns[0]?.text ?? '');
      if (firstCall) {
        firstCall = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { title: `最新:${req.recentTurns[0]?.text}`, rawTitle: '', model: 'mock-model', durationMs: 1 };
    },
  };
  const { controller } = makeController(adapter, store, provider, { debounceMs: 0 }, 1);
  const snap1 = makeSnapshot({ recentTurns: [{ role: 'user', text: 'v1' }], contentHash: 'h1' });
  const snap2 = makeSnapshot({ recentTurns: [{ role: 'user', text: 'v2' }], contentHash: 'h2' });
  const snap3 = makeSnapshot({ recentTurns: [{ role: 'user', text: 'v3' }], contentHash: 'h3' });

  adapter.snapshots = [snap1];
  await controller.refresh('manual');
  await controller.resummarizeNow(snap1.conversationId);
  await new Promise((r) => setTimeout(r, 10));

  // While v1 is in-flight, enqueue v2 and v3; queue should coalesce to v3 only.
  adapter.snapshots = [snap2];
  await controller.refresh('manual');
  await controller.resummarizeNow(snap2.conversationId);
  adapter.snapshots = [snap3];
  await controller.refresh('manual');
  await controller.resummarizeNow(snap3.conversationId);

  releaseFirst();
  await controller.waitForIdle();

  assert.deepEqual(seenHashes, ['v1', 'v3']);
  assert.equal(store.get(snap1.conversationId)?.aiTitle, '最新:v3');
  controller.dispose();
});

test('stripAntigravityTags and parseTranscriptTurns extract clean user/assistant turns', () => {
  const jsonl = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-23T01:00:00Z',
      content: '<USER_REQUEST>\n实现缓存层\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-23T01:00:02Z',
      content: '',
      tool_calls: [{ name: 'read_file' }],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-23T01:00:10Z',
      content: '已完成 Redis 缓存封装并通过单测。',
    }),
  ].join('\n');

  assert.equal(stripAntigravityTags('<USER_REQUEST>你好</USER_REQUEST><USER_SETTINGS_CHANGE>x</USER_SETTINGS_CHANGE>'), '你好');
  const parsed = parseTranscriptTurns(jsonl, 3);
  assert.equal(parsed.turnCount, 2);
  assert.equal(parsed.firstUserMessage, '实现缓存层');
  assert.equal(parsed.turns[0].role, 'user');
  assert.equal(parsed.turns[1].role, 'assistant');
});

test('computeContentHash ignores title changes and changes with new turns', () => {
  const turns1 = [{ role: 'user' as const, text: 'hello', stepIndex: 0 }];
  const turns2 = [
    { role: 'user' as const, text: 'hello', stepIndex: 0 },
    { role: 'assistant' as const, text: 'world', stepIndex: 1 },
  ];
  assert.equal(computeContentHash(turns1, 'summary-a'), computeContentHash(turns1, 'summary-b'));
  assert.notEqual(computeContentHash(turns1, 'summary-a'), computeContentHash(turns2, 'summary-a'));
});

test('resolveTitle enforces customTitle > aiTitle > originalTitle priority', () => {
  assert.equal(resolveTitle({ originalTitle: 'orig' }), 'orig');
  assert.equal(resolveTitle({ originalTitle: 'orig', aiTitle: 'ai' }), 'ai');
  assert.equal(resolveTitle({ originalTitle: 'orig', aiTitle: 'ai', customTitle: 'custom' }), 'custom');
});

test('buildSummaryMessages switches between first turn and incremental modes', () => {
  const first = buildSummaryMessages({
    conversationId: 'id',
    currentTitle: 'orig',
    originalTitle: 'orig',
    recentTurns: [{ role: 'user', text: '新建项目' }],
    isFirstTurn: true,
    maxTitleLength: 64,
    includeStatusPrefix: true,
    systemPrompt: 'sys',
    temperature: 0.2,
    maxTokens: 80,
    timeoutMs: 5000,
  });
  assert.match(first[1].content, /首轮/);

  const next = buildSummaryMessages({
    conversationId: 'id',
    currentTitle: '缓存层 · 初始化',
    originalTitle: '实现缓存层',
    recentTurns: [{ role: 'assistant', text: '测试全部通过' }],
    isFirstTurn: false,
    maxTitleLength: 64,
    includeStatusPrefix: false,
    systemPrompt: 'sys',
    temperature: 0.2,
    maxTokens: 80,
    timeoutMs: 5000,
  });
  assert.match(next[0].content, /不要添加任何状态标签前缀或 Emoji/);
  assert.match(next[1].content, /当前标题: 缓存层 · 初始化/);
});

test('locked conversation skips auto-summarize with zero provider calls', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  let calls = 0;
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'mock-model',
    async summarize(): Promise<SummaryResult> {
      calls++;
      return { title: '不应该被调用', rawTitle: '不应该被调用', model: 'mock-model', durationMs: 1 };
    },
  };
  const { controller } = makeController(adapter, store, provider);
  const snap = makeSnapshot();
  adapter.snapshots = [snap];

  await controller.refresh('manual');
  await controller.setLocked(snap.conversationId, true);

  const scheduled = controller.scheduleAutoSummarize(makeSnapshot({ contentHash: 'newhash' }), { reason: 'transcript' });
  assert.equal(scheduled, false);
  await controller.resummarizeNow(snap.conversationId); // without allowWhileLocked
  await controller.waitForIdle();

  assert.equal(calls, 0);
  controller.dispose();
});

test('manual rename auto-locks title and syncs native title', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'mock-model',
    async summarize(): Promise<SummaryResult> {
      return { title: 'AI 标题', rawTitle: 'AI 标题', model: 'mock-model', durationMs: 1 };
    },
  };
  const { controller } = makeController(adapter, store, provider, { autoLockOnManualRename: true });
  const snap = makeSnapshot();
  adapter.snapshots = [snap];

  await controller.refresh('manual');
  const updated = await controller.rename(snap.conversationId, '我的自定义标题');

  assert.equal(updated?.customTitle, '我的自定义标题');
  assert.equal(updated?.isLocked, true);
  assert.deepEqual(adapter.nativeUpdates, [{ id: snap.conversationId, title: '我的自定义标题' }]);

  const scheduled = controller.scheduleAutoSummarize(makeSnapshot({ contentHash: 'changed' }), { reason: 'transcript' });
  assert.equal(scheduled, false);
  controller.dispose();
});

test('dedup skips unchanged hash and runs once for new content', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  let calls = 0;
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'mock-model',
    async summarize(req: SummaryRequest): Promise<SummaryResult> {
      calls++;
      return { title: `总结 #${calls}`, rawTitle: `总结 #${calls}`, model: 'mock-model', durationMs: 5 };
    },
  };
  const { controller } = makeController(adapter, store, provider, { debounceMs: 5 });
  const snap1 = makeSnapshot({ contentHash: 'hash-1' });
  adapter.snapshots = [snap1];

  await controller.refresh('manual');
  assert.equal(controller.scheduleAutoSummarize(snap1, { reason: 'transcript' }), true);
  await new Promise((r) => setTimeout(r, 30));
  await controller.waitForIdle();

  assert.equal(calls, 1);
  assert.equal(store.get(snap1.conversationId)?.aiTitle, '总结 #1');
  assert.equal(store.get(snap1.conversationId)?.lastSummarizedHash, 'hash-1');

  // Same hash should be skipped
  assert.equal(controller.scheduleAutoSummarize(snap1, { reason: 'transcript' }), false);

  // Changed hash triggers update
  const snap2 = makeSnapshot({ contentHash: 'hash-2' });
  adapter.snapshots = [snap2];
  await controller.refresh('transcript', [snap2.conversationId]);
  await new Promise((r) => setTimeout(r, 30));
  await controller.waitForIdle();

  assert.equal(calls, 2);
  assert.equal(store.get(snap1.conversationId)?.aiTitle, '总结 #2');
  controller.dispose();
});

test('race protection discards stale AI response when user locks or renames mid-flight', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  let resolveSummary!: (value: SummaryResult) => void;
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'slow-model',
    summarize(): Promise<SummaryResult> {
      return new Promise((resolve) => {
        resolveSummary = resolve;
      });
    },
  };
  const { controller } = makeController(adapter, store, provider, { debounceMs: 0 });
  const snap = makeSnapshot({ contentHash: 'hash-race' });
  adapter.snapshots = [snap];

  await controller.refresh('manual');
  await controller.resummarizeNow(snap.conversationId);
  await new Promise((r) => setTimeout(r, 10));

  // User manually renames (and auto-locks) while LLM request is in-flight.
  await controller.rename(snap.conversationId, '用户优先标题');

  // Stale LLM response arrives later.
  resolveSummary({ title: '过期的 AI 标题', rawTitle: '过期的 AI 标题', model: 'slow-model', durationMs: 100 });
  await controller.waitForIdle();

  const finalMeta = store.get(snap.conversationId);
  assert.equal(finalMeta?.customTitle, '用户优先标题');
  assert.equal(finalMeta?.aiTitle, undefined);
  assert.equal(finalMeta?.isLocked, true);
  assert.deepEqual(adapter.nativeUpdates, [{ id: snap.conversationId, title: '用户优先标题' }]);
  controller.dispose();
});

test('provider failure preserves existing title and records error log', async () => {
  const adapter = new FakeAdapter();
  const store = new MemoryStore();
  const provider: SummarizerProvider = {
    id: 'mock',
    modelLabel: 'failing-model',
    async summarize(): Promise<SummaryResult> {
      throw new Error('HTTP 500: upstream error');
    },
  };
  const { controller, logger } = makeController(adapter, store, provider);
  const snap = makeSnapshot();
  adapter.snapshots = [snap];

  await controller.refresh('manual');
  await controller.resummarizeNow(snap.conversationId);
  await controller.waitForIdle();

  assert.equal(resolveTitle(store.get(snap.conversationId)!), snap.originalTitle);
  assert.ok(logger.logs.some((line) => line.startsWith('ERROR:')));
  controller.dispose();
});

test('parseAgyModelsOutput parses ANSI-cleaned model lists and skips headers', () => {
  const sample = [
    'Fetching available models...',
    'MODEL ID                   DISPLAY NAME               TIER',
    '-------------------------- -------------------------- ----',
    '\x1b[32mgemini-4-hydrogen\x1b[0m          Gemini 4 Hydrogen          fast',
    '- flash_lite - Lightweight fast model',
    'gemini-4-hydrogen          Gemini 4 Hydrogen          duplicate',
    'gemini-pro-orchestrator',
  ].join('\n');

  const models = parseAgyModelsOutput(sample);
  assert.deepEqual(models.map((m) => m.id), [
    'gemini-4-hydrogen',
    'flash_lite',
    'gemini-pro-orchestrator',
  ]);
  assert.equal(models[0].label, 'Gemini 4 Hydrogen');
  assert.equal(models[0].detail, 'fast');
  assert.equal(models[1].label, 'Lightweight fast model');
});

test('formatModelBadge formats Antigravity providers clearly', () => {
  assert.equal(
    formatModelBadge({ id: 'a', label: 'A', provider: 'antigravity-cli', model: 'gemini-4-hydrogen' }),
    'agy:gemini-4-hydrogen',
  );
  assert.equal(
    formatModelBadge({ id: 'b', label: 'B', provider: 'antigravity-ls', model: 'flash_lite' }),
    'antigravity:flash_lite',
  );
});

test('buildAgySummaryPrompt injects TEMP_PROMPT_MARKER and forbids tool calls', () => {
  const prompt = buildAgySummaryPrompt({
    conversationId: 'conv-1',
    currentTitle: '旧标题',
    originalTitle: '原始标题',
    recentTurns: [{ role: 'user', text: '优化缓存层' }],
    isFirstTurn: false,
    maxTitleLength: 64,
    includeStatusPrefix: true,
    systemPrompt: '系统提示',
    temperature: 0.2,
    maxTokens: 80,
    timeoutMs: 5000,
  });
  assert.ok(prompt.startsWith(TEMP_PROMPT_MARKER));
  assert.match(prompt, /不要调用任何工具/);
});

test('isTempTranscript only flags conversations whose first USER_INPUT starts with marker', () => {
  const tempJsonl = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: `<USER_REQUEST>\n${TEMP_PROMPT_MARKER}\n\n请总结标题\n</USER_REQUEST>`,
    }),
  ].join('\n');
  const normalMentioningMarker = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>帮我排查插件报错</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: `<USER_REQUEST>${TEMP_PROMPT_MARKER} 是什么</USER_REQUEST>`,
    }),
  ].join('\n');
  assert.equal(isTempTranscript(tempJsonl, TEMP_PROMPT_MARKER), true);
  assert.equal(isTempTranscript(normalMentioningMarker, TEMP_PROMPT_MARKER), false);
});

test('formatAgyExecError surfaces exit code, timeout signal, stderr/stdout, and strips raw -p prompt', () => {
  const msgWithCmdOnly = formatAgyExecError(
    {
      name: 'Error',
      message: 'Command failed: C:\\agy.exe -p 你是一个对话标题总结助手 very long prompt...',
      code: 1,
      killed: true,
      signal: 'SIGTERM',
    },
    '',
    '',
  );
  assert.match(msgWithCmdOnly, /执行超时被终止/);
  assert.match(msgWithCmdOnly, /signal=SIGTERM/);
  assert.match(msgWithCmdOnly, /code=1/);
  assert.doesNotMatch(msgWithCmdOnly, /对话标题总结助手/);

  const msgWithStderr = formatAgyExecError(
    { name: 'Error', message: 'Command failed: ...', code: 2 },
    'stdout text',
    'rate limit exceeded',
  );
  assert.match(msgWithStderr, /code=2/);
  assert.match(msgWithStderr, /rate limit exceeded/);
  assert.doesNotMatch(msgWithStderr, /stdout text/);

  const msgWithStdout = formatAgyExecError(
    { name: 'Error', message: 'Command failed: ...', code: 1 },
    'upstream unavailable',
    '',
  );
  assert.match(msgWithStdout, /upstream unavailable/);
});

test('extractLatestAssistantReply picks final non-empty MODEL PLANNER_RESPONSE', () => {
  const jsonl = [
    JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '' }),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '初稿标题' }),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '[已完成] 鉴权模块 · 修复 401' }),
  ].join('\n');
  assert.equal(extractLatestAssistantReply(jsonl), '[已完成] 鉴权模块 · 修复 401');
});

test('AntigravityLsProvider creates temp conversation, reads reply, and always deletes it', async () => {
  const tmpBrain = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-title-test-'));
  const tempConvId = '99999999-9999-9999-9999-999999999999';
  const logDir = path.join(tmpBrain, tempConvId, '.system_generated', 'logs');
  await fs.mkdir(logDir, { recursive: true });
  await fs.writeFile(
    path.join(logDir, 'transcript.jsonl'),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: '[已完成] 测试 · 清理验证' }),
    'utf8',
  );

  const calledMethods: Array<{ method: string; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop() ?? '';
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calledMethods.push({ method, body });
    if (method === 'CreateConversation') {
      return new Response(JSON.stringify({ conversation: { id: tempConvId, state: { runState: 'RUN_STATE_RUNNING' } } }), {
        status: 200,
      });
    }
    if (method === 'GetConversation') {
      return new Response(JSON.stringify({ id: tempConvId, state: { runState: 'RUN_STATE_IDLE' } }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  try {
    const provider = new AntigravityLsProvider(
      { id: 'agyls-lite', label: 'Flash Lite', provider: 'antigravity-ls', model: 'flash_lite' },
      {
        getLsAddress: () => '127.0.0.1:9999',
        getLsCsrfToken: async () => 'test-csrf',
        getBrainDir: () => tmpBrain,
        pollIntervalMs: 10,
      },
    );

    const res = await provider.summarize({
      conversationId: 'orig-id',
      currentTitle: '旧标题',
      originalTitle: '原始标题',
      recentTurns: [{ role: 'user', text: '测试总结' }],
      isFirstTurn: false,
      maxTitleLength: 64,
      includeStatusPrefix: true,
      systemPrompt: 'sys',
      temperature: 0.2,
      maxTokens: 80,
      timeoutMs: 5000,
    });

    assert.equal(res.title, '✅ 测试 · 清理验证');
    assert.equal(res.model, 'antigravity:flash_lite');
    assert.deepEqual(
      calledMethods.map((c) => c.method),
      ['CreateConversation', 'GetConversation', 'DeleteConversation'],
    );
    assert.equal(calledMethods[0].body.model, 'flash_lite');
    assert.deepEqual(calledMethods[0].body.tags, [TEMP_TITLE_TAG]);
    assert.equal(calledMethods[2].body.conversationId, tempConvId);
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(tmpBrain, { recursive: true, force: true });
  }
});
