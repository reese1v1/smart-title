import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeContentHash,
  deriveTitleFromText,
  isTempTranscript,
  parseTranscriptTurns,
} from '../../src/adapters/conversationAdapter';
import { MetadataStore, resolveDisplayTitle } from '../../src/store/metadataStore';
import { AntigravityCliProvider } from '../../src/summarizer/antigravityCliProvider';
import {
  AntigravityLsProvider,
  TEMP_TITLE_MARKER,
  TEMP_TITLE_TAG,
  TEMP_PROMPT_MARKER,
} from '../../src/summarizer/antigravityLsProvider';
import { OpenAiCompatProvider } from '../../src/summarizer/openaiCompatProvider';
import { formatModelBadge, sanitizeTitle, type SummarizerProvider } from '../../src/summarizer/provider';
import type { ConversationMeta, ModelProfile } from '../../src/types';
import { AppSettingsStore } from './settingsStore';

interface LsConversation {
  id: string;
  metadata?: {
    createTime?: string;
    parentConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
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

function getArg(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.slice(2).includes(flag);
}

function resolveDataDir(): string {
  if (process.env.SMART_CHAT_TITLE_DATA_DIR?.trim()) {
    return process.env.SMART_CHAT_TITLE_DATA_DIR.trim();
  }
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appData, 'plugin_data', 'smart-chat-title');
}

function resolveBrainDir(settingsBrainDir: string): string {
  if (settingsBrainDir.trim()) {
    return settingsBrainDir.trim();
  }
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appData, 'brain');
}

function appendLog(dataDir: string, settingsStore: AppSettingsStore, level: 'INFO' | 'WARN' | 'ERROR', raw: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const logFile = path.join(dataDir, 'activity.log');
    fs.appendFileSync(
      logFile,
      `${JSON.stringify({ time: new Date().toISOString(), level, message: settingsStore.redact(raw) })}\n`,
      'utf8',
    );
  } catch {
    // Ignore log errors.
  }
}

async function callLs<T>(
  address: string,
  token: string,
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`http://${address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': token,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`ConversationService/${method} HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

function isTempConversation(conv: LsConversation): boolean {
  return (
    conv.annotations?.title === TEMP_TITLE_MARKER ||
    Boolean(conv.metadata?.tags?.includes(TEMP_TITLE_TAG)) ||
    Boolean(conv.annotations?.tags?.includes(TEMP_TITLE_TAG)) ||
    Boolean(conv.metadata?.parentConversationId)
  );
}

function createProvider(
  profile: ModelProfile,
  settingsStore: AppSettingsStore,
  lsAddress: string,
  lsToken: string,
): SummarizerProvider | undefined {
  const s = settingsStore.getSettings();
  if (profile.provider === 'antigravity-ls') {
    return new AntigravityLsProvider(profile, {
      getLsAddress: () => lsAddress || s.lsAddress,
      getLsCsrfToken: async () => lsToken || settingsStore.getLsCsrfToken(),
      getBrainDir: () => resolveBrainDir(s.brainDir),
    });
  }
  if (profile.provider === 'antigravity-cli') {
    return new AntigravityCliProvider(profile, () => s.agyCliPath);
  }
  if (profile.provider === 'openai-compat') {
    return new OpenAiCompatProvider(profile, async () => settingsStore.getApiKey(profile.id));
  }
  return undefined;
}

async function runSingleUpdate(): Promise<void> {
  const dataDir = resolveDataDir();
  const settingsStore = new AppSettingsStore(dataDir);
  const settings = settingsStore.getSettings();
  const force = hasFlag('--force');
  const conversationId = (getArg('--id') || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const rawTitle = getArg('--title') ?? '';

  if (!conversationId || !rawTitle.trim()) {
    console.log('SKIP: missing conversationId or --title');
    return;
  }
  if (!settings.autoSummarize && !force) {
    console.log('SKIP: autoSummarize disabled');
    return;
  }

  const metadataStore = new MetadataStore(dataDir);
  await metadataStore.load(true);
  const existing = metadataStore.get(conversationId);
  if (existing?.isLocked && !force) {
    appendLog(dataDir, settingsStore, 'INFO', `规则自动更新跳过 [${conversationId.slice(0, 8)}]: 标题已锁定`);
    console.log(`SKIP_LOCKED: ${conversationId.slice(0, 8)}`);
    return;
  }

  const stageArg = getArg('--stage');
  const cleaned = sanitizeTitle(
    rawTitle,
    settings.maxTitleLength,
    settings.includeStatusPrefix,
    stageArg,
    settings.customStageIcons,
  );
  if (!cleaned) {
    console.log('SKIP: sanitized title empty');
    return;
  }

  const lsAddress = (settings.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const lsToken = (settingsStore.getLsCsrfToken() || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  const brainDir = resolveBrainDir(settings.brainDir);
  const transcriptPath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let parsed;
  try {
    if (fs.existsSync(transcriptPath)) {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      if (isTempTranscript(raw, TEMP_PROMPT_MARKER)) {
        return;
      }
      parsed = parseTranscriptTurns(raw, settings.contextWindowTurns);
    }
  } catch {
    // Ignore transcript read errors.
  }

  let originalTitle = existing?.originalTitle;
  if (!originalTitle && lsAddress && lsToken) {
    try {
      const conv = await callLs<LsConversation>(lsAddress, lsToken, 'GetConversation', { conversationId });
      if (isTempConversation(conv)) {
        return;
      }
      originalTitle = deriveTitleFromText(conv.state?.summary || parsed?.firstUserMessage || conv.annotations?.title || '新对话');
    } catch {
      // Fallback below.
    }
  }
  if (!originalTitle) {
    originalTitle = deriveTitleFromText(parsed?.firstUserMessage || '新对话');
  }

  const contentHash = computeContentHash(parsed?.turns ?? [], originalTitle, parsed?.turnCount ?? 0);
  const modelLabel = getArg('--model') || 'agent:inline';
  const now = Date.now();

  const updated: ConversationMeta = {
    ...(existing ?? {
      conversationId,
      originalTitle,
      isLocked: false,
      lastUpdatedAt: parsed?.lastTimestamp ?? now,
    }),
    originalTitle,
    aiTitle: cleaned,
    customTitle: force ? undefined : existing?.customTitle,
    lastUpdatedAt: Math.max(existing?.lastUpdatedAt ?? 0, parsed?.lastTimestamp ?? now),
    lastSummarizedAt: now,
    lastSummarizedHash: contentHash,
    lastSummaryModel: modelLabel,
  };
  await metadataStore.set(updated);

  const finalTitle = resolveDisplayTitle(updated);
  appendLog(dataDir, settingsStore, 'INFO', `规则自动总结 [${conversationId.slice(0, 8)}] (${modelLabel}) -> "${finalTitle}"`);

  if (settings.syncToNativeTitle && lsAddress && lsToken) {
    await callLs(lsAddress, lsToken, 'UpdateConversation', {
      conversationId,
      annotations: { title: finalTitle },
    });
  }
  console.log(`UPDATED: ${conversationId.slice(0, 8)} -> ${finalTitle}`);
}

async function runBatchSummarize(): Promise<void> {
  const dataDir = resolveDataDir();
  const settingsStore = new AppSettingsStore(dataDir);
  const settings = settingsStore.getSettings();
  const metadataStore = new MetadataStore(dataDir);
  await metadataStore.load(true);

  const lsAddress = (settings.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const lsToken = (settingsStore.getLsCsrfToken() || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  const profile = settingsStore.getActiveProfile();
  if (!profile) {
    throw new Error('未找到可用的模型预设');
  }
  const provider = createProvider(profile, settingsStore, lsAddress, lsToken);
  if (!provider) {
    throw new Error(`不支持的模型类型: ${profile.provider}`);
  }

  // Fetch conversations from ConversationService when reachable, else brain dir.
  const brainDir = resolveBrainDir(settings.brainDir);
  const targets: Array<{ id: string; summary: string; updateTimeMs: number }> = [];

  if (lsAddress && lsToken) {
    let pageToken: string | undefined;
    for (let page = 0; page < 4; page++) {
      const payload: Record<string, unknown> = { pageSize: 50, includeArchived: false };
      if (pageToken) payload.pageToken = pageToken;
      const res = await callLs<LsListResponse>(lsAddress, lsToken, 'ListConversations', payload);
      for (const conv of res.conversations ?? []) {
        if (isTempConversation(conv)) continue;
        targets.push({
          id: conv.id,
          summary: conv.state?.summary?.trim() || '',
          updateTimeMs: conv.state?.updateTime ? Date.parse(conv.state.updateTime) || Date.now() : Date.now(),
        });
      }
      if (!res.nextPageToken) break;
      pageToken = res.nextPageToken;
    }
  } else {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !uuidRe.test(entry.name)) continue;
      targets.push({ id: entry.name, summary: '', updateTimeMs: Date.now() });
    }
  }

  const onlyUnlocked = targets.filter((t) => !metadataStore.get(t.id)?.isLocked);
  const skippedLocked = targets.length - onlyUnlocked.length;
  appendLog(
    dataDir,
    settingsStore,
    'INFO',
    `一键总结开始: 待处理 ${onlyUnlocked.length} 条未锁定对话（跳过 ${skippedLocked} 条已锁定，模型 ${formatModelBadge(profile)}）`,
  );

  let okCount = 0;
  let failCount = 0;
  let cursor = 0;
  const concurrency = 2;

  async function worker(): Promise<void> {
    while (cursor < onlyUnlocked.length) {
      const target = onlyUnlocked[cursor++];
      const transcriptPath = path.join(brainDir, target.id, '.system_generated', 'logs', 'transcript.jsonl');
      let parsed;
      try {
        if (fs.existsSync(transcriptPath)) {
          const raw = fs.readFileSync(transcriptPath, 'utf8');
          if (raw.includes(TEMP_PROMPT_MARKER) || raw.includes(TEMP_TITLE_TAG)) {
            continue;
          }
          parsed = parseTranscriptTurns(raw, settings.contextWindowTurns);
        }
      } catch {
        // Ignore transcript read errors.
      }

      const existing = metadataStore.get(target.id);
      if (existing?.isLocked) {
        continue;
      }
      const originalTitle =
        existing?.originalTitle || deriveTitleFromText(target.summary || parsed?.firstUserMessage || '新对话');
      const recentTurns =
        parsed && parsed.turns.length > 0
          ? parsed.turns
          : target.summary
            ? [{ role: 'user' as const, text: target.summary }]
            : [];
      if (recentTurns.length === 0) {
        continue;
      }

      const contentHash = computeContentHash(parsed?.turns ?? [], target.summary || originalTitle, parsed?.turnCount ?? 0);
      const currentTitle = existing ? resolveDisplayTitle(existing) : originalTitle;
      const isFirstTurn = !existing?.aiTitle && (parsed?.turnCount ?? 1) <= 2;

      try {
        const result = await provider!.summarize({
          conversationId: target.id,
          currentTitle,
          originalTitle,
          recentTurns,
          isFirstTurn,
          maxTitleLength: settings.maxTitleLength,
          includeStatusPrefix: settings.includeStatusPrefix,
          customStageIcons: settings.customStageIcons,
          systemPrompt: settings.summaryPrompt,
          temperature: settings.temperature,
          maxTokens: settings.maxTokens,
          timeoutMs: settings.requestTimeoutMs,
        });

        await metadataStore.load(true);
        const latest = metadataStore.get(target.id);
        if (latest?.isLocked || (latest?.customTitle && latest.customTitle !== existing?.customTitle)) {
          appendLog(dataDir, settingsStore, 'INFO', `一键总结丢弃 [${target.id.slice(0, 8)}]: 期间发生锁定或重命名`);
          continue;
        }

        const now = Date.now();
        const updated: ConversationMeta = {
          ...(latest ?? {
            conversationId: target.id,
            originalTitle,
            isLocked: false,
            lastUpdatedAt: target.updateTimeMs,
          }),
          originalTitle,
          aiTitle: result.title,
          lastUpdatedAt: Math.max(latest?.lastUpdatedAt ?? 0, parsed?.lastTimestamp ?? target.updateTimeMs),
          lastSummarizedAt: now,
          lastSummarizedHash: contentHash,
          lastSummaryModel: result.model,
        };
        await metadataStore.set(updated);

        if (settings.syncToNativeTitle && lsAddress && lsToken) {
          await callLs(lsAddress, lsToken, 'UpdateConversation', {
            conversationId: target.id,
            annotations: { title: resolveDisplayTitle(updated) },
          });
        }
        okCount++;
        appendLog(
          dataDir,
          settingsStore,
          'INFO',
          `一键总结完成 [${target.id.slice(0, 8)}] (${result.model}, ${result.durationMs}ms) -> "${result.title}"`,
        );
      } catch (err) {
        failCount++;
        appendLog(
          dataDir,
          settingsStore,
          'ERROR',
          `一键总结失败 [${target.id.slice(0, 8)}]: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, onlyUnlocked.length) }, () => worker()));

  const pendingFile = path.join(dataDir, 'pending-batch.json');
  try {
    if (fs.existsSync(pendingFile)) {
      fs.unlinkSync(pendingFile);
    }
  } catch {
    // Ignore cleanup errors.
  }

  appendLog(
    dataDir,
    settingsStore,
    'INFO',
    `一键总结结束: 成功 ${okCount} 条，失败 ${failCount} 条，跳过锁定 ${skippedLocked} 条`,
  );
  console.log(`BATCH_DONE: updated=${okCount}, failed=${failCount}, skippedLocked=${skippedLocked}`);
}

async function main(): Promise<void> {
  if (hasFlag('--batch')) {
    await runBatchSummarize();
  } else {
    await runSingleUpdate();
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
