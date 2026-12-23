import type { ModelProfile, SummaryRequest, SummaryResult, SummaryUsage } from '../types';
import {
  buildSummaryMessages,
  isLocalBaseUrl,
  sanitizeTitle,
  type SummarizerProvider,
} from './provider';

interface OpenAiCompatResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

export class OpenAiCompatProvider implements SummarizerProvider {
  readonly id: string;
  readonly modelLabel: string;

  constructor(
    private readonly profile: ModelProfile,
    private readonly getApiKey: () => Promise<string | undefined>,
  ) {
    this.id = profile.id;
    this.modelLabel = profile.model?.trim() || profile.label;
  }

  async summarize(request: SummaryRequest): Promise<SummaryResult> {
    const baseUrl = this.profile.baseUrl?.trim().replace(/\/+$/, '');
    const model = this.profile.model?.trim();
    if (!baseUrl) {
      throw new Error(`模型预设 "${this.profile.label}" 缺少 baseUrl`);
    }
    if (!model) {
      throw new Error(`模型预设 "${this.profile.label}" 缺少 model`);
    }

    const apiKey = (await this.getApiKey())?.trim();
    if (!apiKey && !isLocalBaseUrl(baseUrl)) {
      throw new Error(`模型预设 "${this.profile.label}" 未配置 API Key（请执行命令「配置模型 API Key」）`);
    }

    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const messages = buildSummaryMessages(request);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(3000, request.timeoutMs));
    const onExternalAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        clearTimeout(timeout);
        throw new Error('请求已取消');
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const startedAt = Date.now();
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages,
          temperature: request.temperature,
          max_tokens: request.maxTokens,
          stream: false,
        }),
        signal: controller.signal,
      });

      const rawBody = await response.text();
      if (!response.ok) {
        let errorDetail = rawBody.slice(0, 200);
        try {
          const parsed = JSON.parse(rawBody) as OpenAiCompatResponse;
          if (parsed.error?.message) {
            errorDetail = parsed.error.message;
          }
        } catch {
          // Keep truncated raw body.
        }
        throw new Error(`HTTP ${response.status}: ${errorDetail}`);
      }

      const data = JSON.parse(rawBody) as OpenAiCompatResponse;
      const rawTitle = data.choices?.[0]?.message?.content ?? '';
      const cleaned = sanitizeTitle(
        rawTitle,
        request.maxTitleLength,
        request.includeStatusPrefix,
        undefined,
        request.customStageIcons,
      );
      if (!cleaned) {
        throw new Error('模型返回了空标题');
      }

      const usage: SummaryUsage | undefined = data.usage
        ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined;

      return {
        title: cleaned,
        rawTitle,
        model,
        usage,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
