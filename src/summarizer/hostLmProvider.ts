import * as vscode from 'vscode';
import type { ModelProfile, SummaryRequest, SummaryResult } from '../types';
import { buildSummaryMessages, sanitizeTitle, type SummarizerProvider } from './provider';

interface RuntimeLanguageModelChat {
  id?: string;
  name?: string;
  family?: string;
  sendRequest(
    messages: unknown[],
    options: Record<string, unknown>,
    token: vscode.CancellationToken,
  ): Promise<{ text: AsyncIterable<string> }>;
}

interface RuntimeLmApi {
  selectChatModels(selector?: Record<string, string>): Promise<RuntimeLanguageModelChat[]>;
}

interface RuntimeChatMessageFactory {
  User(content: string): unknown;
}

export class HostLmProvider implements SummarizerProvider {
  readonly id: string;
  readonly modelLabel: string;

  constructor(private readonly profile: ModelProfile) {
    this.id = profile.id;
    this.modelLabel = profile.model?.trim() || 'host-lm';
  }

  static isSupported(): boolean {
    const lm = (vscode as unknown as { lm?: RuntimeLmApi }).lm;
    return typeof lm?.selectChatModels === 'function';
  }

  async summarize(request: SummaryRequest): Promise<SummaryResult> {
    const vscodeAny = vscode as unknown as {
      lm?: RuntimeLmApi;
      LanguageModelChatMessage?: RuntimeChatMessageFactory;
    };
    if (!vscodeAny.lm?.selectChatModels || !vscodeAny.LanguageModelChatMessage?.User) {
      throw new Error('当前宿主未提供可用的 vscode.lm 语言模型 API，请切换至 OpenAI 兼容模型。');
    }

    const selector: Record<string, string> = {};
    const targetModel = this.profile.model?.trim();
    if (targetModel) {
      selector.family = targetModel;
    }

    const models = await vscodeAny.lm.selectChatModels(Object.keys(selector).length > 0 ? selector : undefined);
    const chosen = models[0];
    if (!chosen) {
      throw new Error('宿主 vscode.lm 未返回可用模型，请确认已登录并启用相关模型或改用 OpenAI 兼容接口。');
    }

    const promptMessages = buildSummaryMessages(request);
    const combinedPrompt = promptMessages.map((m) => m.content).join('\n\n');
    const cts = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => cts.cancel(), Math.max(3000, request.timeoutMs));
    const onExternalAbort = () => cts.cancel();
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const startedAt = Date.now();
    try {
      const response = await chosen.sendRequest(
        [vscodeAny.LanguageModelChatMessage.User(combinedPrompt)],
        {},
        cts.token,
      );
      let rawTitle = '';
      for await (const fragment of response.text) {
        rawTitle += fragment;
      }
      const cleaned = sanitizeTitle(
        rawTitle,
        request.maxTitleLength,
        request.includeStatusPrefix,
        undefined,
        request.customStageIcons,
      );
      if (!cleaned) {
        throw new Error('宿主模型返回了空标题');
      }
      return {
        title: cleaned,
        rawTitle,
        model: chosen.name || chosen.id || chosen.family || 'host-lm',
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onExternalAbort);
      cts.dispose();
    }
  }
}
