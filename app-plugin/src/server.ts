import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AntigravityAdapter } from '../../src/adapters/antigravityAdapter';
import { TitleController } from '../../src/core/titleController';
import { MetadataStore } from '../../src/store/metadataStore';
import { listAgyModels, resolveAgyBinary, AntigravityCliProvider } from '../../src/summarizer/antigravityCliProvider';
import { AntigravityLsProvider, BUILTIN_ANTIGRAVITY_TIERS } from '../../src/summarizer/antigravityLsProvider';
import { OpenAiCompatProvider } from '../../src/summarizer/openaiCompatProvider';
import {
  STAGE_ICON_DEFS,
  formatModelBadge,
  isLocalBaseUrl,
  type SummarizerProvider,
} from '../../src/summarizer/provider';
import type { Logger, ModelProfile } from '../../src/types';
import { AppSettingsStore } from './settingsStore';

const APP_URI = 'ui://smart-chat-title/app.html';
const RESOURCE_MIME = 'text/html;profile=mcp-app';

function parseArgValue(flag: string): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

const dataDir =
  parseArgValue('--data_dir') ||
  process.env.SMART_CHAT_TITLE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'smart-chat-title');

const htmlPath =
  process.env.SMART_CHAT_TITLE_HTML ||
  path.join(__dirname, 'app.html');

fs.mkdirSync(dataDir, { recursive: true });

const settingsStore = new AppSettingsStore(dataDir);
const metadataStore = new MetadataStore(dataDir);

const activityLogPath = path.join(dataDir, 'activity.log');
const memLogs: Array<{ time: string; level: 'INFO' | 'WARN' | 'ERROR'; message: string }> = [];
const MAX_LOGS = 200;

function pushLog(level: 'INFO' | 'WARN' | 'ERROR', raw: string): void {
  const entry = { time: new Date().toISOString(), level, message: settingsStore.redact(raw) };
  memLogs.push(entry);
  if (memLogs.length > MAX_LOGS) {
    memLogs.splice(0, memLogs.length - MAX_LOGS);
  }
  try {
    fs.appendFileSync(activityLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Ignore file log write failures.
  }
  process.stderr.write(`[smart-chat-title] [${level}] ${entry.message}\n`);
}

function readMergedLogs(): Array<{ time: string; level: 'INFO' | 'WARN' | 'ERROR'; message: string }> {
  try {
    if (fs.existsSync(activityLogPath)) {
      const lines = fs.readFileSync(activityLogPath, 'utf8').trim().split('\n').slice(-100);
      const parsed: Array<{ time: string; level: 'INFO' | 'WARN' | 'ERROR'; message: string }> = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line) as { time?: string; level?: string; message?: string };
          if (item.time && item.message) {
            parsed.push({
              time: item.time,
              level: item.level === 'ERROR' || item.level === 'WARN' ? item.level : 'INFO',
              message: settingsStore.redact(item.message),
            });
          }
        } catch {
          continue;
        }
      }
      if (parsed.length > 0) {
        return parsed.slice(-80).reverse();
      }
    }
  } catch {
    // Fallback to in-memory logs.
  }
  return memLogs.slice(-80).reverse();
}

const logger: Logger = {
  info: (msg) => pushLog('INFO', msg),
  warn: (msg) => pushLog('WARN', msg),
  error: (msg) => pushLog('ERROR', msg),
};

function createProvider(profile: ModelProfile): SummarizerProvider | undefined {
  if (profile.provider === 'antigravity-cli') {
    return new AntigravityCliProvider(profile, () => settingsStore.getSettings().agyCliPath);
  }
  if (profile.provider === 'antigravity-ls') {
    return new AntigravityLsProvider(profile, {
      getLsAddress: () => settingsStore.getSettings().lsAddress,
      getLsCsrfToken: async () => settingsStore.getLsCsrfToken(),
      getBrainDir: () => settingsStore.getSettings().brainDir,
    });
  }
  if (profile.provider === 'openai-compat') {
    return new OpenAiCompatProvider(profile, async () => settingsStore.getApiKey(profile.id));
  }
  return undefined;
}

const adapter = new AntigravityAdapter({
  getLsAddress: () => settingsStore.getSettings().lsAddress,
  getLsCsrfToken: async () => settingsStore.getLsCsrfToken(),
  getBrainDir: () => settingsStore.getSettings().brainDir,
  getPollIntervalMs: () => settingsStore.getSettings().pollIntervalMs,
  getSyncToNativeTitle: () => settingsStore.getSettings().syncToNativeTitle,
  logger,
});

function hasLsCredsInMcp(): boolean {
  const s = settingsStore.getSettings();
  const addr = (s.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = (settingsStore.getLsCsrfToken() || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  return Boolean(addr && token);
}

const FALLBACK_AGY_MODEL = 'gemini-4-hydrogen-low';

function createEffectiveProvider(profile: ModelProfile): { provider: SummarizerProvider; usedFallback: boolean } | undefined {
  if (profile.provider === 'antigravity-ls' && !hasLsCredsInMcp()) {
    const agyBinary = resolveAgyBinary(settingsStore.getSettings().agyCliPath);
    if (agyBinary) {
      return {
        provider: new AntigravityCliProvider(
          {
            id: 'agy-auto-fallback',
            label: 'Antigravity CLI (自动回退)',
            provider: 'antigravity-cli',
            model: FALLBACK_AGY_MODEL,
          },
          () => settingsStore.getSettings().agyCliPath,
        ),
        usedFallback: true,
      };
    }
  }
  const direct = createProvider(profile);
  return direct ? { provider: direct, usedFallback: false } : undefined;
}

const controller = new TitleController({
  adapter,
  store: metadataStore,
  getConfig: () => {
    settingsStore.reload();
    const s = settingsStore.getSettings();
    const active = settingsStore.getActiveProfile();
    // When running antigravity-ls without LS credentials in MCP process env,
    // let Solution A (rules/AGENTS.md) handle turn-by-turn auto-summarization
    // natively without spawning extra background processes.
    const delegateAutoToHook = active?.provider === 'antigravity-ls' && !hasLsCredsInMcp();
    return {
      autoSummarize: delegateAutoToHook ? false : s.autoSummarize,
      autoSummarizeSkipReason: delegateAutoToHook ? '已交由方案 A（rules/AGENTS.md）每轮自动同步原生标题' : undefined,
      autoLockOnManualRename: s.autoLockOnManualRename,
      debounceMs: s.debounceMs,
      maxTitleLength: s.maxTitleLength,
      includeStatusPrefix: s.includeStatusPrefix,
      customStageIcons: s.customStageIcons,
      summaryPrompt: s.summaryPrompt,
      contextWindowTurns: s.contextWindowTurns,
      temperature: s.temperature,
      maxTokens: s.maxTokens,
      requestTimeoutMs: s.requestTimeoutMs,
    };
  },
  getProvider: () => {
    settingsStore.reload();
    const active = settingsStore.getActiveProfile();
    return active ? createEffectiveProvider(active)?.provider : undefined;
  },
  logger,
  redact: (text) => settingsStore.redact(text),
  concurrency: 2,
});

adapter.onDidChange((event) => {
  void (async () => {
    await metadataStore.load(true);
    await controller.refresh(event.reason, event.conversationIds);
  })();
});

function buildStatePayload() {
  settingsStore.reload();
  const settings = settingsStore.getSettings();
  const activeProfile = settingsStore.getActiveProfile();
  const items = controller.getItems().map((entry) => ({
    conversationId: entry.meta.conversationId,
    displayTitle: entry.displayTitle,
    originalTitle: entry.meta.originalTitle,
    aiTitle: entry.meta.aiTitle ?? null,
    customTitle: entry.meta.customTitle ?? null,
    isLocked: entry.meta.isLocked,
    isSummarizing: entry.isSummarizing,
    runState: entry.snapshot.runState,
    pinned: Boolean(entry.snapshot.pinned),
    lastUpdatedAt: entry.meta.lastUpdatedAt,
    lastSummarizedAt: entry.meta.lastSummarizedAt ?? null,
    lastSummaryModel: entry.meta.lastSummaryModel ?? null,
    source: entry.snapshot.source,
    turnCount: entry.snapshot.turnCount,
  }));

  const agyBinary = resolveAgyBinary(settings.agyCliPath);
  const apiKeyStatus = settingsStore.getApiKeyStatusMap();

  return {
    status: adapter.getStatus(),
    settings,
    activeProfileId: activeProfile?.id ?? '',
    activeModelLabel: activeProfile ? formatModelBadge(activeProfile) : '未配置模型',
    hasLsCsrfToken: settingsStore.hasLsCsrfToken(),
    hasEnvLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
    hasEnvCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
    stopHookActive: true,
    agyDetected: Boolean(agyBinary),
    apiKeyStatus,
    profiles: settings.modelProfiles.map((p) => ({
      ...p,
      badge: formatModelBadge(p),
      isLocal: p.provider === 'openai-compat' ? isLocalBaseUrl(p.baseUrl) : false,
      hasApiKey: Boolean(apiKeyStatus[p.id]),
    })),
    builtinAntigravityTiers: BUILTIN_ANTIGRAVITY_TIERS,
    stageIcons: STAGE_ICON_DEFS.map((d) => {
      const custom = settings.customStageIcons?.[d.key]?.trim();
      return {
        key: d.key,
        icon: custom || d.icon,
        defaultIcon: d.icon,
        label: d.label,
        isCustom: Boolean(custom && custom !== d.icon),
      };
    }),
    items,
    logs: readMergedLogs(),
  };
}

function appResult(payload: Record<string, unknown>, textSummary?: string) {
  return {
    content: [{ type: 'text' as const, text: textSummary ?? JSON.stringify({ ok: true }) }],
    structuredContent: payload,
  };
}

const server = new McpServer(
  {
    name: 'smart-chat-title',
    version: '0.1.0',
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  },
);

server.resource(
  'Smart Title UI',
  APP_URI,
  {
    mimeType: RESOURCE_MIME,
    description: 'Antigravity Smart Title interactive manager UI',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const html = fs.readFileSync(htmlPath, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME,
          text: html,
        },
      ],
    };
  },
);

// Primary entrypoint tool: appears in left sidebar ("global") AND side pane "+" menu ("aux_pane")
server.registerTool(
  'open_smart_chat_title',
  {
    title: 'Smart Title',
    description: '打开 Smart Title 对话智能标题管理面板，查看、搜索、重命名、锁定对话标题，支持固化阶段图标、一键总结全部与切换模型。',
    inputSchema: {},
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Smart Title', hideFloatingComposer: true },
          { type: 'global', title: 'Smart Title' },
        ],
      },
    },
  },
  async () => {
    await controller.refresh('manual');
    const state = buildStatePayload();
    return appResult(
      state,
      `已打开 Smart Title（共 ${state.items.length} 条对话，当前模型：${state.activeModelLabel}，数据源：${state.status.mode}）。`,
    );
  },
);

// Model-callable helper tools
server.registerTool(
  'list_smart_chat_titles',
  {
    title: 'List Smart Chat Titles',
    description: '列出当前受管理的对话标题、锁定状态与最近更新时间。',
    inputSchema: {},
  },
  async () => {
    await controller.refresh('manual');
    const state = buildStatePayload();
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              model: state.activeModelLabel,
              status: state.status.mode,
              items: state.items.map((i) => ({
                conversationId: i.conversationId,
                displayTitle: i.displayTitle,
                originalTitle: i.originalTitle,
                isLocked: i.isLocked,
                lastSummaryModel: i.lastSummaryModel,
              })),
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.registerTool(
  'rename_smart_chat_title',
  {
    title: 'Rename Smart Chat Title',
    description: '手动重命名指定对话标题（遵循 autoLockOnManualRename 自动锁定策略）。',
    inputSchema: {
      conversationId: z.string(),
      title: z.string(),
    },
  },
  async ({ conversationId, title }) => {
    await controller.refresh('manual');
    const updated = await controller.rename(conversationId, title);
    return {
      content: [
        {
          type: 'text',
          text: updated
            ? `已重命名 [${conversationId.slice(0, 8)}] -> "${updated.customTitle ?? updated.originalTitle}" (locked=${updated.isLocked})`
            : '未找到对应对话',
        },
      ],
    };
  },
);

server.registerTool(
  'set_smart_chat_title_lock',
  {
    title: 'Lock or Unlock Chat Title',
    description: '锁定或解锁指定对话标题；锁定后自动总结会跳过该对话。',
    inputSchema: {
      conversationId: z.string(),
      locked: z.boolean(),
    },
  },
  async ({ conversationId, locked }) => {
    await controller.refresh('manual');
    const updated = await controller.setLocked(conversationId, locked);
    return {
      content: [
        {
          type: 'text',
          text: updated
            ? `已${locked ? '锁定' : '解锁'} [${conversationId.slice(0, 8)}]`
            : '未找到对应对话',
        },
      ],
    };
  },
);

const BATCH_COMMAND = 'node "$env:USERPROFILE/.gemini/config/plugins/smart-chat-title/server/sync-title.cjs" --batch';

server.registerTool(
  'resummarize_all_smart_chat_titles',
  {
    title: 'Summarize All Unlocked Chat Titles',
    description: '一键总结更新当前所有未锁定对话的标题（自动跳过已锁定对话）。',
    inputSchema: {},
  },
  async () => {
    await metadataStore.load(true);
    await controller.refresh('manual');
    const items = controller.getItems();
    const unlocked = items.filter((item) => !item.meta.isLocked);
    const skippedLocked = items.length - unlocked.length;
    const active = settingsStore.getActiveProfile();

    const hasAgyFallback = Boolean(resolveAgyBinary(settingsStore.getSettings().agyCliPath));
    if (active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && !hasAgyFallback) {
      const pendingPath = path.join(dataDir, 'pending-batch.json');
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({ createdAt: Date.now(), model: formatModelBadge(active), count: unlocked.length }, null, 2),
        'utf8',
      );
      return {
        content: [
          {
            type: 'text',
            text: `请直接运行以下命令完成一键总结全部 ${unlocked.length} 条未锁定对话（跳过 ${skippedLocked} 条已锁定）：\n${BATCH_COMMAND}`,
          },
        ],
      };
    }

    const usedFallback = active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && hasAgyFallback;
    for (const item of unlocked) {
      await controller.resummarizeNow(item.meta.conversationId, { allowWhileLocked: false });
    }
    return {
      content: [
        {
          type: 'text',
          text: usedFallback
            ? `已自动通过 agy CLI (${FALLBACK_AGY_MODEL}) 将 ${unlocked.length} 条未锁定对话加入总结队列（跳过 ${skippedLocked} 条已锁定）。`
            : `已将 ${unlocked.length} 条未锁定对话加入总结队列（跳过 ${skippedLocked} 条已锁定）。`,
        },
      ],
    };
  },
);

// App-only tools (hidden from model; called directly from app.html)
const APP_ONLY = { ui: { visibility: ['app'] as Array<'app' | 'model'> } };

server.registerTool(
  'app_get_state',
  {
    title: 'Get App State',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    await metadataStore.load(true);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_refresh',
  {
    title: 'Refresh Conversations',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    await metadataStore.load(true);
    await controller.refresh('manual');
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_rename',
  {
    title: 'Rename Conversation',
    inputSchema: {
      conversationId: z.string(),
      title: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ conversationId, title }) => {
    await metadataStore.load(true);
    await controller.rename(conversationId, title);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_set_locked',
  {
    title: 'Set Conversation Lock',
    inputSchema: {
      conversationId: z.string(),
      locked: z.boolean(),
    },
    _meta: APP_ONLY,
  },
  async ({ conversationId, locked }) => {
    await metadataStore.load(true);
    await controller.setLocked(conversationId, locked);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_resummarize',
  {
    title: 'Resummarize Conversation',
    inputSchema: {
      conversationId: z.string(),
      allowWhileLocked: z.boolean().optional(),
      unlockFirst: z.boolean().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ conversationId, allowWhileLocked, unlockFirst }) => {
    await metadataStore.load(true);
    const active = settingsStore.getActiveProfile();
    const hasAgyFallback = Boolean(resolveAgyBinary(settingsStore.getSettings().agyCliPath));
    if (active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && !hasAgyFallback) {
      logger.warn(
        `UI 手动触发 [${conversationId.slice(0, 8)}] 跳过：未检测到 LS 凭证且未安装 agy CLI。`,
      );
      return appResult({
        ...buildStatePayload(),
        notice: '未检测到 LS 连接且未安装 agy CLI；请在「设置」填写 LS 连接、安装 agy 或切换至 OpenAI 兼容模型。',
      });
    }
    const usedFallback = active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && hasAgyFallback;
    if (usedFallback) {
      logger.info(`UI 手动触发 [${conversationId.slice(0, 8)}]：自动使用 agy CLI (${FALLBACK_AGY_MODEL})`);
    }
    if (unlockFirst) {
      await controller.setLocked(conversationId, false);
    }
    await controller.resummarizeNow(conversationId, { allowWhileLocked: Boolean(allowWhileLocked) });
    return appResult({
      ...buildStatePayload(),
      notice: usedFallback ? `已自动通过 agy CLI (${FALLBACK_AGY_MODEL}) 提交总结` : undefined,
    });
  },
);

server.registerTool(
  'app_resummarize_all',
  {
    title: 'Resummarize All Unlocked Conversations',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    await metadataStore.load(true);
    await controller.refresh('manual');
    const items = controller.getItems();
    const unlocked = items.filter((item) => !item.meta.isLocked);
    const skippedLocked = items.length - unlocked.length;
    const active = settingsStore.getActiveProfile();

    if (unlocked.length === 0) {
      return appResult({
        ...buildStatePayload(),
        notice: `没有待总结的未锁定对话（已跳过 ${skippedLocked} 条锁定对话）。`,
      });
    }

    const hasAgyFallback = Boolean(resolveAgyBinary(settingsStore.getSettings().agyCliPath));
    if (active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && !hasAgyFallback) {
      const pendingPath = path.join(dataDir, 'pending-batch.json');
      fs.writeFileSync(
        pendingPath,
        JSON.stringify({ createdAt: Date.now(), model: formatModelBadge(active), count: unlocked.length }, null, 2),
        'utf8',
      );
      logger.info(`已触发一键批量总结: 待处理 ${unlocked.length} 条（跳过 ${skippedLocked} 条已锁定）`);
      return appResult({
        ...buildStatePayload(),
        batchPending: {
          count: unlocked.length,
          skippedLocked,
          command: BATCH_COMMAND,
          prompt: `请立即执行 Smart Title 一键总结全部未锁定对话并回报结果：\n${BATCH_COMMAND}`,
        },
        notice: `正在准备批量总结 ${unlocked.length} 条未锁定对话（跳过 ${skippedLocked} 条锁定）...`,
      });
    }

    const usedFallback = active?.provider === 'antigravity-ls' && !hasLsCredsInMcp() && hasAgyFallback;
    for (const item of unlocked) {
      await controller.resummarizeNow(item.meta.conversationId, { allowWhileLocked: false });
    }
    const modeNote = usedFallback ? `（自动使用 agy CLI · ${FALLBACK_AGY_MODEL}）` : '';
    logger.info(`一键总结已入队${modeNote}: ${unlocked.length} 条未锁定对话（跳过 ${skippedLocked} 条已锁定）`);
    return appResult({
      ...buildStatePayload(),
      notice: `已开始总结 ${unlocked.length} 条未锁定对话${modeNote}，跳过 ${skippedLocked} 条已锁定。`,
    });
  },
);

server.registerTool(
  'app_set_stage_icon',
  {
    title: 'Set Custom Stage Icon',
    inputSchema: {
      stage: z.string(),
      icon: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ stage, icon }) => {
    const valid = STAGE_ICON_DEFS.some((d) => d.key === stage);
    if (!valid) {
      return appResult(buildStatePayload());
    }
    settingsStore.setCustomStageIcon(stage, icon);
    logger.info(icon.trim() ? `已自定义阶段图标 [${stage}] -> ${icon.trim()}` : `已恢复阶段默认图标 [${stage}]`);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_restore_original',
  {
    title: 'Restore Original Title',
    inputSchema: {
      conversationId: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ conversationId }) => {
    await metadataStore.load(true);
    await controller.restoreOriginal(conversationId);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_set_active_profile',
  {
    title: 'Set Active Model Profile',
    inputSchema: {
      profileId: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ profileId }) => {
    settingsStore.updateSettings({ activeProfileId: profileId });
    logger.info(`已切换总结模型预设 -> ${profileId}`);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_save_profile',
  {
    title: 'Save Custom Model Profile',
    inputSchema: {
      id: z.string().optional(),
      label: z.string(),
      provider: z.enum(['antigravity-ls', 'antigravity-cli', 'openai-compat']),
      baseUrl: z.string().optional(),
      model: z.string().optional(),
      apiKey: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ id, label, provider, baseUrl, model, apiKey }) => {
    const slug = (id?.trim() || `${provider}-${label}-${model || 'default'}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    const profile: ModelProfile = {
      id: slug || `custom-${Date.now()}`,
      label: label.trim(),
      provider,
      baseUrl: provider === 'openai-compat' ? baseUrl?.trim() : undefined,
      model: model?.trim() ?? '',
    };
    settingsStore.upsertProfile(profile);
    if (provider === 'openai-compat' && typeof apiKey === 'string' && apiKey.trim().length > 0) {
      settingsStore.setApiKey(profile.id, apiKey);
    }
    logger.info(`已保存并切换模型预设 -> ${profile.label} (${formatModelBadge(profile)})`);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_delete_profile',
  {
    title: 'Delete Custom Model Profile',
    inputSchema: {
      profileId: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ profileId }) => {
    settingsStore.deleteProfile(profileId);
    logger.info(`已删除模型预设 -> ${profileId}`);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_set_api_key',
  {
    title: 'Set Profile API Key',
    inputSchema: {
      profileId: z.string(),
      apiKey: z.string(),
    },
    _meta: APP_ONLY,
  },
  async ({ profileId, apiKey }) => {
    settingsStore.setApiKey(profileId, apiKey);
    logger.info(apiKey.trim() ? `已更新 API Key [${profileId}]` : `已清除 API Key [${profileId}]`);
    return appResult(buildStatePayload());
  },
);

server.registerTool(
  'app_discover_agy_models',
  {
    title: 'Discover Antigravity CLI Models',
    inputSchema: {},
    _meta: APP_ONLY,
  },
  async () => {
    const agyBinary = resolveAgyBinary(settingsStore.getSettings().agyCliPath);
    try {
      const models = await listAgyModels(settingsStore.getSettings().agyCliPath);
      return appResult({
        agyDetected: Boolean(agyBinary),
        cliModels: models,
        builtinTiers: BUILTIN_ANTIGRAVITY_TIERS,
      });
    } catch (err) {
      return appResult({
        agyDetected: Boolean(agyBinary),
        cliModels: [],
        builtinTiers: BUILTIN_ANTIGRAVITY_TIERS,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
);

server.registerTool(
  'app_update_settings',
  {
    title: 'Update Settings',
    inputSchema: {
      autoSummarize: z.boolean().optional(),
      autoLockOnManualRename: z.boolean().optional(),
      includeStatusPrefix: z.boolean().optional(),
      syncToNativeTitle: z.boolean().optional(),
      debounceMs: z.number().optional(),
      maxTitleLength: z.number().optional(),
      contextWindowTurns: z.number().optional(),
      temperature: z.number().optional(),
      maxTokens: z.number().optional(),
      requestTimeoutMs: z.number().optional(),
      pollIntervalMs: z.number().optional(),
      summaryPrompt: z.string().optional(),
      lsAddress: z.string().optional(),
      lsCsrfToken: z.string().optional(),
      brainDir: z.string().optional(),
      agyCliPath: z.string().optional(),
    },
    _meta: APP_ONLY,
  },
  async ({ lsCsrfToken, ...patch }) => {
    settingsStore.updateSettings(patch);
    if (typeof lsCsrfToken === 'string') {
      settingsStore.setLsCsrfToken(lsCsrfToken);
    }
    adapter.refreshConfig();
    await controller.refresh('manual');
    return appResult(buildStatePayload());
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await metadataStore.load(true);
  logger.info(`Smart Title MCP App 已启动 (dataDir=${dataDir})`);
  await controller.refresh('manual');
  const active = settingsStore.getActiveProfile();
  if (active?.provider === 'antigravity-ls' && !hasLsCredsInMcp()) {
    logger.info('已启用方案 A（插件规则 rules/AGENTS.md）：每轮对话结束由 Agent 自动总结并同步原生侧边栏标题。');
  }
  logger.info(`数据源状态: ${adapter.getStatus().detail}`);
  adapter.start();
}

process.on('SIGINT', () => {
  controller.dispose();
  adapter.dispose();
  process.exit(0);
});

process.on('SIGTERM', () => {
  controller.dispose();
  adapter.dispose();
  process.exit(0);
});

main().catch((err) => {
  logger.error(`启动失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
