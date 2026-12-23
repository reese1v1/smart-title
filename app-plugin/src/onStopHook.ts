import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeContentHash,
  deriveTitleFromText,
  isTempTranscript,
  parseTranscriptTurns,
  stripAntigravityTags,
} from '../../src/adapters/conversationAdapter';
import { MetadataStore, resolveDisplayTitle } from '../../src/store/metadataStore';
import { AntigravityCliProvider } from '../../src/summarizer/antigravityCliProvider';
import {
  AntigravityLsProvider,
  TEMP_PROMPT_MARKER,
  TEMP_TITLE_MARKER,
  TEMP_TITLE_TAG,
} from '../../src/summarizer/antigravityLsProvider';
import { OpenAiCompatProvider } from '../../src/summarizer/openaiCompatProvider';
import { formatModelBadge, type SummarizerProvider } from '../../src/summarizer/provider';
import type { ConversationMeta, ModelProfile } from '../../src/types';
import { AppSettingsStore } from './settingsStore';

interface LsConversationResponse {
  id?: string;
  metadata?: {
    parentConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
  };
  state?: {
    summary?: string;
    updateTime?: string;
  };
}

function resolveDataDir(): string {
  if (process.env.SMART_CHAT_TITLE_DATA_DIR?.trim()) {
    return process.env.SMART_CHAT_TITLE_DATA_DIR.trim();
  }
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appData, 'plugin_data', 'smart-chat-title');
}

function appendLog(dataDir: string, settingsStore: AppSettingsStore, level: 'INFO' | 'WARN' | 'ERROR', raw: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const logFile = path.join(dataDir, 'activity.log');
    const line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      message: settingsStore.redact(raw),
    });
    fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch {
    // Ignore log write failures.
  }
}

async function readStdinJson(): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) {
    return {};
  }
  return new Promise((resolve) => {
    let raw = '';
    const timer = setTimeout(() => {
      resolve({});
    }, 800);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      const trimmed = raw.trim();
      if (!trimmed) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve({});
    });
  });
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

function createProvider(
  profile: ModelProfile,
  settingsStore: AppSettingsStore,
  lsAddress?: string,
  lsToken?: string,
): SummarizerProvider | undefined {
  const s = settingsStore.getSettings();
  if (profile.provider === 'antigravity-ls') {
    return new AntigravityLsProvider(profile, {
      getLsAddress: () => lsAddress || s.lsAddress,
      getLsCsrfToken: async () => lsToken || settingsStore.getLsCsrfToken(),
      getBrainDir: () => s.brainDir,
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

async function main(): Promise<void> {
  // Defense-in-depth recursion guard for subprocesses launched by AntigravityCliProvider.
  if (process.env.SMART_CHAT_TITLE_INTERNAL === '1') {
    return;
  }

  const dataDir = resolveDataDir();
  const settingsStore = new AppSettingsStore(dataDir);
  const log = (level: 'INFO' | 'WARN' | 'ERROR', msg: string) => appendLog(dataDir, settingsStore, level, msg);

  const hookInput = await readStdinJson();
  const lastUserInput =
    typeof hookInput.lastUserInput === 'string' ? stripAntigravityTags(hookInput.lastUserInput) : '';
  if (lastUserInput.startsWith(TEMP_PROMPT_MARKER)) {
    return;
  }

  const rawConvId =
    (typeof hookInput.conversationId === 'string' && hookInput.conversationId) ||
    (typeof hookInput.conversation_id === 'string' && hookInput.conversation_id) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    '';
  const conversationId = rawConvId.trim();
  const lsAddress = (settingsStore.getSettings().lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const lsToken = (settingsStore.getLsCsrfToken() || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();

  log(
    'INFO',
    `Stop Hook 已触发: id=${conversationId ? conversationId.slice(0, 8) : 'none'}, hasLsAddr=${Boolean(lsAddress)}, hasLsToken=${Boolean(lsToken)}, stdinKeys=${Object.keys(hookInput).join(',') || 'empty'}`,
  );

  if (!conversationId) {
    return;
  }

  const settings = settingsStore.getSettings();
  if (!settings.autoSummarize) {
    log('INFO', `Stop Hook 跳过 [${conversationId.slice(0, 8)}]: autoSummarize 已关闭`);
    return;
  }

  // Check metadata via ConversationService when available to skip temporary/subagent conversations.
  let convInfo: LsConversationResponse | undefined;
  if (lsAddress && lsToken) {
    try {
      convInfo = await callLs<LsConversationResponse>(lsAddress, lsToken, 'GetConversation', { conversationId });
      if (
        convInfo.annotations?.title === TEMP_TITLE_MARKER ||
        convInfo.metadata?.tags?.includes(TEMP_TITLE_TAG) ||
        convInfo.annotations?.tags?.includes(TEMP_TITLE_TAG)
      ) {
        return;
      }
      if (convInfo.metadata?.parentConversationId) {
        return;
      }
    } catch (err) {
      log('WARN', `Stop Hook GetConversation 失败 [${conversationId.slice(0, 8)}]: ${(err as Error).message}`);
    }
  }

  const metadataStore = new MetadataStore(dataDir);
  await metadataStore.load(true);
  const existing = metadataStore.get(conversationId);
  if (existing?.isLocked) {
    log('INFO', `Stop Hook 跳过 [${conversationId.slice(0, 8)}]: 标题已锁定`);
    return;
  }

  const stdinTranscript =
    (typeof hookInput.transcriptPath === 'string' && hookInput.transcriptPath.trim()) ||
    (typeof hookInput.transcript_path === 'string' && hookInput.transcript_path.trim()) ||
    '';
  const brainDir =
    settings.brainDir.trim() ||
    path.join(process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(os.homedir(), '.gemini', 'antigravity'), 'brain');
  const transcriptPath =
    stdinTranscript || path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');

  let parsed = undefined;
  try {
    if (fs.existsSync(transcriptPath)) {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      if (isTempTranscript(raw, TEMP_PROMPT_MARKER)) {
        return;
      }
      parsed = parseTranscriptTurns(raw, settings.contextWindowTurns);
    }
  } catch {
    // Ignore transcript read failure and fall back to LS summary.
  }

  const summary = convInfo?.state?.summary?.trim() || '';
  const originalTitle =
    existing?.originalTitle ||
    deriveTitleFromText(summary || parsed?.firstUserMessage || convInfo?.annotations?.title || '新对话');
  const recentTurns =
    parsed && parsed.turns.length > 0
      ? parsed.turns
      : summary
        ? [{ role: 'user' as const, text: summary }]
        : [];
  if (recentTurns.length === 0) {
    return;
  }

  const contentHash = computeContentHash(parsed?.turns ?? [], summary || originalTitle, parsed?.turnCount ?? 0);
  if (existing?.lastSummarizedHash && existing.lastSummarizedHash === contentHash) {
    log('INFO', `Stop Hook 跳过 [${conversationId.slice(0, 8)}]: 内容哈希未变化 (${contentHash})`);
    return;
  }

  const profile = settingsStore.getActiveProfile();
  if (!profile) {
    log('WARN', `Stop Hook 跳过 [${conversationId.slice(0, 8)}]: 未配置模型预设`);
    return;
  }

  if (profile.provider === 'antigravity-ls' && (!lsAddress || !lsToken)) {
    // Under Solution A (rules/AGENTS.md), the agent handles antigravity-ls updates natively
    // without needing LS credentials in the hook subprocess. Stay quiet to avoid log noise.
    return;
  }

  const provider = createProvider(profile, settingsStore, lsAddress, lsToken);
  if (!provider) {
    log('WARN', `Stop Hook 跳过 [${conversationId.slice(0, 8)}]: 不支持的模型类型 ${profile.provider}`);
    return;
  }

  const currentTitle = existing ? resolveDisplayTitle(existing) : originalTitle;
  const isFirstTurn = !existing?.aiTitle && (parsed?.turnCount ?? 1) <= 2;

  log('INFO', `Stop Hook 触发总结 [${conversationId.slice(0, 8)}] (${formatModelBadge(profile)})`);
  const result = await provider.summarize({
    conversationId,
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

  // Race guard: reload metadata from disk before writing in case user locked/renamed mid-flight.
  await metadataStore.load(true);
  const latest = metadataStore.get(conversationId);
  if (latest?.isLocked) {
    log('INFO', `Stop Hook 丢弃结果 [${conversationId.slice(0, 8)}]: 请求期间标题被锁定`);
    return;
  }
  if (latest?.customTitle && latest.customTitle !== existing?.customTitle) {
    log('INFO', `Stop Hook 丢弃结果 [${conversationId.slice(0, 8)}]: 请求期间发生手动重命名`);
    return;
  }

  const now = Date.now();
  const updated: ConversationMeta = {
    ...(latest ?? {
      conversationId,
      originalTitle,
      isLocked: false,
      lastUpdatedAt: parsed?.lastTimestamp ?? now,
    }),
    aiTitle: result.title,
    lastUpdatedAt: Math.max(latest?.lastUpdatedAt ?? 0, parsed?.lastTimestamp ?? now),
    lastSummarizedAt: now,
    lastSummarizedHash: contentHash,
    lastSummaryModel: result.model,
  };
  await metadataStore.set(updated);

  const usageText = result.usage?.totalTokens ? `, tokens=${result.usage.totalTokens}` : '';
  log('INFO', `Stop Hook 总结完成 [${conversationId.slice(0, 8)}] (${result.model}, ${result.durationMs}ms${usageText}) -> "${result.title}"`);

  if (settings.syncToNativeTitle && lsAddress && lsToken) {
    await callLs(lsAddress, lsToken, 'UpdateConversation', {
      conversationId,
      annotations: { title: resolveDisplayTitle(updated) },
    });
    log('INFO', `已同步原生侧边栏标题 [${conversationId.slice(0, 8)}] -> "${resolveDisplayTitle(updated)}"`);
  }
}

main()
  .catch((err) => {
    const dataDir = resolveDataDir();
    const settingsStore = new AppSettingsStore(dataDir);
    appendLog(dataDir, settingsStore, 'ERROR', `Stop Hook 执行失败: ${err instanceof Error ? err.message : String(err)}`);
  })
  .finally(() => {
    process.stdout.write('{}');
  });
