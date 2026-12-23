import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ModelProfile, SummaryRequest, SummaryResult } from '../types';
import { buildSummaryMessages, sanitizeTitle, type SummarizerProvider } from './provider';

export const TEMP_TITLE_TAG = 'smart-title-tmp';
export const TEMP_TITLE_MARKER = '[SmartTitleTemp]';
export const TEMP_PROMPT_MARKER = '<!-- smart-title-tmp -->';

export interface AntigravityLsProviderOptions {
  getLsAddress: () => string | undefined;
  getLsCsrfToken: () => Promise<string | undefined>;
  getBrainDir: () => string;
  pollIntervalMs?: number;
}

interface LsCreateResponse {
  conversation?: {
    id?: string;
    state?: {
      runState?: string;
    };
  };
}

interface LsGetResponse {
  id?: string;
  state?: {
    runState?: string;
  };
}

export const BUILTIN_ANTIGRAVITY_TIERS = [
  { id: 'flash_lite', label: 'Antigravity Flash Lite（轻量快速）', detail: '推荐用于标题总结，低延迟、省配额' },
  { id: 'flash', label: 'Antigravity Flash（均衡）', detail: '兼顾速度与总结质量' },
  { id: 'pro', label: 'Antigravity Pro（高质量）', detail: '质量更高，配额消耗较大' },
] as const;

export function extractLatestAssistantReply(jsonlContent: string): string {
  const lines = jsonlContent.split('\n');
  let latest = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        entry.type === 'PLANNER_RESPONSE' &&
        entry.source === 'MODEL' &&
        typeof entry.content === 'string' &&
        entry.content.trim().length > 0
      ) {
        latest = entry.content.trim();
      }
    } catch {
      continue;
    }
  }
  return latest;
}

export class AntigravityLsProvider implements SummarizerProvider {
  readonly id: string;
  readonly modelLabel: string;

  constructor(
    private readonly profile: ModelProfile,
    private readonly options: AntigravityLsProviderOptions,
  ) {
    this.id = profile.id;
    const model = profile.model?.trim() || 'flash_lite';
    this.modelLabel = `antigravity:${model}`;
  }

  private async resolveCredentials(): Promise<{ address: string; token: string }> {
    const configured = this.options.getLsAddress()?.trim();
    const rawAddr = configured || process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const address = rawAddr?.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const secretToken = await this.options.getLsCsrfToken();
    const token = secretToken?.trim() || process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!address || !token) {
      throw new Error(
        '未检测到 Antigravity Language Server 连接信息。请确保处于 Antigravity 环境或执行「配置 Antigravity LS 连接」。',
      );
    }
    return { address, token };
  }

  private resolveBrainDir(): string {
    const configured = this.options.getBrainDir().trim();
    return configured || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  }

  private async callLs<T>(
    creds: { address: string; token: string },
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(`http://${creds.address}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': creds.token,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new Error(`ConversationService/${method} HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }

  async summarize(request: SummaryRequest): Promise<SummaryResult> {
    const creds = await this.resolveCredentials();
    const model = this.profile.model?.trim() || 'flash_lite';
    const promptMessages = buildSummaryMessages(request);
    const combinedPrompt = [
      TEMP_PROMPT_MARKER,
      ...promptMessages.map((m) => m.content),
      '',
      '重要约束：不要调用任何工具，直接用纯文本输出最终标题。',
    ].join('\n\n');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(5000, request.timeoutMs));
    const onExternalAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const startedAt = Date.now();
    let tempId: string | undefined;
    try {
      const created = await this.callLs<LsCreateResponse>(
        creds,
        'CreateConversation',
        {
          title: TEMP_TITLE_MARKER,
          model,
          tags: [TEMP_TITLE_TAG],
          prompt: [{ text: combinedPrompt }],
        },
        controller.signal,
      );

      tempId = created.conversation?.id;
      if (!tempId) {
        throw new Error('ConversationService/CreateConversation 未返回对话 ID');
      }

      const pollMs = Math.max(250, this.options.pollIntervalMs ?? 600);
      while (true) {
        if (controller.signal.aborted) {
          throw new Error('请求超时或已取消');
        }
        await delay(pollMs, controller.signal);
        const state = await this.callLs<LsGetResponse>(
          creds,
          'GetConversation',
          { conversationId: tempId },
          controller.signal,
        );
        if (state.state?.runState === 'RUN_STATE_IDLE') {
          break;
        }
      }

      const transcriptPath = path.join(this.resolveBrainDir(), tempId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(transcriptPath)) {
        throw new Error('未找到临时对话的 transcript.jsonl，请改用 agy CLI 或 OpenAI 兼容模型');
      }
      const rawJsonl = fs.readFileSync(transcriptPath, 'utf8');
      const rawTitle = extractLatestAssistantReply(rawJsonl);
      const cleaned = sanitizeTitle(
        rawTitle,
        request.maxTitleLength,
        request.includeStatusPrefix,
        undefined,
        request.customStageIcons,
      );
      if (!cleaned) {
        throw new Error('Antigravity 模型返回了空标题');
      }

      return {
        title: cleaned,
        rawTitle,
        model: this.modelLabel,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onExternalAbort);
      if (tempId) {
        // Best-effort cleanup so temporary summarization chats do not clutter the sidebar.
        try {
          await this.callLs(creds, 'DeleteConversation', { conversationId: tempId });
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('请求超时或已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
