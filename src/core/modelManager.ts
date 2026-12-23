import * as vscode from 'vscode';
import type { SecretStore } from '../store/secretStore';
import { AntigravityCliProvider, listAgyModels, resolveAgyBinary } from '../summarizer/antigravityCliProvider';
import { AntigravityLsProvider, BUILTIN_ANTIGRAVITY_TIERS } from '../summarizer/antigravityLsProvider';
import { HostLmProvider } from '../summarizer/hostLmProvider';
import { OpenAiCompatProvider } from '../summarizer/openaiCompatProvider';
import { formatModelBadge, isLocalBaseUrl, type SummarizerProvider } from '../summarizer/provider';
import type { ModelProfile } from '../types';

export interface ModelManagerOptions {
  secretStore: SecretStore;
  getLsAddress: () => string | undefined;
  getLsCsrfToken: () => Promise<string | undefined>;
  getBrainDir: () => string;
  getAgyCliPath: () => string | undefined;
}

export class ModelManager {
  constructor(private readonly options: ModelManagerOptions) {}

  getProfiles(): ModelProfile[] {
    const config = vscode.workspace.getConfiguration('smartChatTitle');
    const profiles = config.get<ModelProfile[]>('modelProfiles', []);
    return Array.isArray(profiles) ? profiles.filter((p) => p && typeof p.id === 'string' && typeof p.label === 'string') : [];
  }

  getActiveProfile(): ModelProfile | undefined {
    const config = vscode.workspace.getConfiguration('smartChatTitle');
    const activeId = config.get<string>('activeProfileId', '');
    const profiles = this.getProfiles();
    return profiles.find((p) => p.id === activeId) ?? profiles[0];
  }

  getActiveProvider(): SummarizerProvider | undefined {
    const profile = this.getActiveProfile();
    if (!profile) {
      return undefined;
    }
    if (profile.provider === 'host-lm') {
      return new HostLmProvider(profile);
    }
    if (profile.provider === 'antigravity-cli') {
      return new AntigravityCliProvider(profile, this.options.getAgyCliPath);
    }
    if (profile.provider === 'antigravity-ls') {
      return new AntigravityLsProvider(profile, {
        getLsAddress: this.options.getLsAddress,
        getLsCsrfToken: this.options.getLsCsrfToken,
        getBrainDir: this.options.getBrainDir,
      });
    }
    return new OpenAiCompatProvider(profile, () => this.options.secretStore.getApiKey(profile.id));
  }

  getActiveModelLabel(): string {
    const profile = this.getActiveProfile();
    return profile ? formatModelBadge(profile) : '未配置模型';
  }

  async setActiveProfile(profileId: string): Promise<void> {
    const config = vscode.workspace.getConfiguration('smartChatTitle');
    await config.update('activeProfileId', profileId, vscode.ConfigurationTarget.Global);
  }

  private async upsertProfileAndActivate(profile: ModelProfile): Promise<ModelProfile> {
    const config = vscode.workspace.getConfiguration('smartChatTitle');
    const existing = this.getProfiles();
    const index = existing.findIndex((item) => item.id === profile.id);
    const next = [...existing];
    if (index >= 0) {
      next[index] = profile;
    } else {
      next.push(profile);
    }
    await config.update('modelProfiles', next, vscode.ConfigurationTarget.Global);
    await config.update('activeProfileId', profile.id, vscode.ConfigurationTarget.Global);
    return profile;
  }

  async pickAndSwitchModel(): Promise<ModelProfile | undefined> {
    const profiles = this.getProfiles();
    const active = this.getActiveProfile();
    const hostLmOk = HostLmProvider.isSupported();
    const agyBinary = resolveAgyBinary(this.options.getAgyCliPath());

    type PickItem = vscode.QuickPickItem & {
      action: 'profile' | 'pick-agy' | 'add-custom';
      profile?: ModelProfile;
    };

    const profileItems: PickItem[] = await Promise.all(
      profiles.map(async (profile) => {
        const isCurrent = profile.id === active?.id;
        let detail = '';
        if (profile.provider === 'host-lm') {
          detail = hostLmOk ? '使用宿主内置 vscode.lm API（免 Key）' : '当前宿主未检测到 vscode.lm API';
        } else if (profile.provider === 'antigravity-cli') {
          detail = `Antigravity CLI（免 Key） · ${agyBinary ? '已检测到 agy' : '需安装 agy 或配置 agyCliPath'}`;
        } else if (profile.provider === 'antigravity-ls') {
          detail = 'Antigravity 会话服务（免 Key，通过临时会话调用并自动清理）';
        } else {
          const hasKey = await this.options.secretStore.hasApiKey(profile.id);
          const local = isLocalBaseUrl(profile.baseUrl);
          detail = `${profile.baseUrl ?? '未设置 baseUrl'} · ${hasKey ? '已配置 API Key' : local ? '本地免 Key' : '未配置 API Key'}`;
        }
        return {
          label: `${isCurrent ? '$(check) ' : ''}${profile.label}`,
          description: formatModelBadge(profile),
          detail,
          action: 'profile' as const,
          profile,
        };
      }),
    );

    const items: PickItem[] = [
      ...profileItems,
      { label: '更多操作', kind: vscode.QuickPickItemKind.Separator, action: 'add-custom' },
      {
        label: '$(cloud-download) 从 Antigravity 选择/导入模型...',
        description: '免 API Key',
        detail: '自动探测 agy models 可用列表，并支持直接选用 flash_lite / flash / pro',
        action: 'pick-agy',
      },
      {
        label: '$(add) 添加自定义模型...',
        description: 'Antigravity / OpenAI 兼容',
        detail: '无需手动编辑 settings.json，支持直接添加 Antigravity 模型或外部 API 模型',
        action: 'add-custom',
      },
    ];

    const selected = await vscode.window.showQuickPick(items, {
      title: '切换对话总结模型',
      placeHolder: '选择已有预设，或直接从 Antigravity 导入/添加模型',
      matchOnDescription: true,
      matchOnDetail: true,
    });

    if (!selected) {
      return undefined;
    }
    if (selected.action === 'pick-agy') {
      return this.pickFromAntigravity();
    }
    if (selected.action === 'add-custom') {
      return this.addCustomModel();
    }
    if (!selected.profile) {
      return undefined;
    }

    await this.setActiveProfile(selected.profile.id);
    if (selected.profile.provider === 'openai-compat' && !isLocalBaseUrl(selected.profile.baseUrl)) {
      const hasKey = await this.options.secretStore.hasApiKey(selected.profile.id);
      if (!hasKey) {
        const action = await vscode.window.showInformationMessage(
          `已切换至 "${selected.profile.label}"，但尚未配置 API Key。`,
          '立即配置 API Key',
        );
        if (action === '立即配置 API Key') {
          await this.configureApiKeyForProfile(selected.profile);
        }
      }
    }
    return selected.profile;
  }

  async pickFromAntigravity(): Promise<ModelProfile | undefined> {
    type AgyChoice = vscode.QuickPickItem & {
      mode: 'cli' | 'ls' | 'custom-id';
      modelId?: string;
      displayLabel?: string;
    };

    const discovered = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: '正在读取 Antigravity 可用模型...',
      },
      async () => {
        try {
          return await listAgyModels(this.options.getAgyCliPath());
        } catch {
          return [];
        }
      },
    );

    const items: AgyChoice[] = [];
    if (discovered.length > 0) {
      items.push({ label: 'Antigravity CLI 实时模型列表 (agy models · 免 Key)', kind: vscode.QuickPickItemKind.Separator, mode: 'cli' });
      for (const m of discovered) {
        items.push({
          label: `$(sparkle) ${m.label}`,
          description: `agy:${m.id}`,
          detail: m.detail || '通过 agy -p --model 调用，无需 API Key',
          mode: 'cli',
          modelId: m.id,
          displayLabel: `Antigravity · ${m.label}`,
        });
      }
    }

    items.push({ label: 'Antigravity 会话服务内置档位 (ConversationService · 免 Key)', kind: vscode.QuickPickItemKind.Separator, mode: 'ls' });
    for (const tier of BUILTIN_ANTIGRAVITY_TIERS) {
      items.push({
        label: `$(hubot) ${tier.label}`,
        description: `antigravity:${tier.id}`,
        detail: tier.detail,
        mode: 'ls',
        modelId: tier.id,
        displayLabel: tier.label,
      });
    }

    items.push({ label: '自定义', kind: vscode.QuickPickItemKind.Separator, mode: 'custom-id' });
    items.push({
      label: '$(edit) 手动输入 Antigravity 模型 ID...',
      description: '如 gemini-4-hydrogen / gemini-pro-orchestrator',
      detail: discovered.length === 0 ? '未检测到 agy CLI，可通过 ConversationService 直接指定模型 ID' : '同时可选择通过 agy CLI 或 ConversationService 调用',
      mode: 'custom-id',
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: '选择 Antigravity 模型（免 API Key）',
      placeHolder: discovered.length > 0 ? '从当前账号可用模型中选择' : '未检测到 agy CLI，可直接选择内置档位或手动输入模型 ID',
      matchOnDescription: true,
      matchOnDetail: true,
    });

    if (!picked) {
      return undefined;
    }

    let modelId = picked.modelId;
    let displayLabel = picked.displayLabel;
    let provider: 'antigravity-cli' | 'antigravity-ls' = picked.mode === 'cli' ? 'antigravity-cli' : 'antigravity-ls';

    if (picked.mode === 'custom-id') {
      const inputId = await vscode.window.showInputBox({
        title: '输入 Antigravity 模型 ID',
        prompt: '例如：flash_lite、flash、pro 或具体模型 ID',
        ignoreFocusOut: true,
      });
      if (!inputId?.trim()) {
        return undefined;
      }
      modelId = inputId.trim();
      displayLabel = `Antigravity · ${modelId}`;
      const backend = await vscode.window.showQuickPick(
        [
          {
            label: 'Antigravity 会话服务 (ConversationService)',
            description: 'antigravity-ls',
            detail: '无需安装 agy CLI；通过临时会话调用后自动删除',
            provider: 'antigravity-ls' as const,
          },
          {
            label: 'Antigravity CLI (agy -p)',
            description: 'antigravity-cli',
            detail: '无头单轮执行；需本机已安装 agy',
            provider: 'antigravity-cli' as const,
          },
        ],
        { title: '选择调用方式' },
      );
      if (!backend) {
        return undefined;
      }
      provider = backend.provider;
    }

    if (!modelId) {
      return undefined;
    }

    const safeSlug = modelId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    const profile: ModelProfile = {
      id: `${provider === 'antigravity-cli' ? 'agy' : 'agyls'}-${safeSlug}`,
      label: displayLabel ?? `Antigravity · ${modelId}`,
      provider,
      model: modelId,
    };
    const saved = await this.upsertProfileAndActivate(profile);
    void vscode.window.showInformationMessage(`已添加并切换至 Antigravity 模型：${saved.label}`);
    return saved;
  }

  async addCustomModel(): Promise<ModelProfile | undefined> {
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: '$(sparkle) Antigravity 模型（免 API Key）',
          description: '从账号模型列表中直接选择',
          detail: '支持 agy models 动态列表或 ConversationService 内置档位 (flash_lite / flash / pro)',
          sourceType: 'antigravity' as const,
        },
        {
          label: '$(key) OpenAI 兼容 API 模型（API Key / 本地 Ollama）',
          description: '自定义 baseUrl + model',
          detail: '支持 Gemini、OpenAI、DeepSeek、Ollama、LM Studio 或自定义中转网关',
          sourceType: 'openai' as const,
        },
      ],
      {
        title: '添加自定义总结模型',
        placeHolder: '选择模型来源类型',
      },
    );
    if (!mode) {
      return undefined;
    }
    if (mode.sourceType === 'antigravity') {
      return this.pickFromAntigravity();
    }

    const label = await vscode.window.showInputBox({
      title: '自定义模型显示名称',
      placeHolder: '例如：公司网关 GPT-4o mini',
      ignoreFocusOut: true,
    });
    if (!label?.trim()) {
      return undefined;
    }
    const baseUrl = await vscode.window.showInputBox({
      title: 'OpenAI 兼容接口 Base URL',
      placeHolder: 'https://api.openai.com/v1 或 http://localhost:11434/v1',
      ignoreFocusOut: true,
    });
    if (!baseUrl?.trim()) {
      return undefined;
    }
    const model = await vscode.window.showInputBox({
      title: '模型 ID',
      placeHolder: '例如：gpt-4o-mini / qwen2.5:7b',
      ignoreFocusOut: true,
    });
    if (!model?.trim()) {
      return undefined;
    }

    const slug = `${label}-${model}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || `custom-${Date.now()}`;
    const profile: ModelProfile = {
      id: `custom-${slug}`,
      label: label.trim(),
      provider: 'openai-compat',
      baseUrl: baseUrl.trim().replace(/\/+$/, ''),
      model: model.trim(),
    };
    const saved = await this.upsertProfileAndActivate(profile);
    if (!isLocalBaseUrl(saved.baseUrl)) {
      const configureNow = await vscode.window.showInformationMessage(
        `已添加并切换至 "${saved.label}"，是否立即配置 API Key？`,
        '立即配置 API Key',
        '稍后配置',
      );
      if (configureNow === '立即配置 API Key') {
        await this.configureApiKeyForProfile(saved);
      }
    }
    return saved;
  }

  async configureApiKey(targetProfileId?: string): Promise<void> {
    const profiles = this.getProfiles().filter((p) => p.provider === 'openai-compat');
    if (profiles.length === 0) {
      void vscode.window.showWarningMessage('没有可配置 API Key 的 OpenAI 兼容模型预设。');
      return;
    }

    let profile = targetProfileId ? profiles.find((p) => p.id === targetProfileId) : undefined;
    if (!profile) {
      const active = this.getActiveProfile();
      const items = await Promise.all(
        profiles.map(async (p) => ({
          label: `${p.id === active?.id ? '$(star-full) ' : ''}${p.label}`,
          description: formatModelBadge(p),
          detail: (await this.options.secretStore.hasApiKey(p.id)) ? '已保存 API Key（选择以更新或清空）' : '尚未配置 API Key',
          profile: p,
        })),
      );
      const picked = await vscode.window.showQuickPick(items, {
        title: '配置模型 API Key（加密保存在 SecretStorage）',
        placeHolder: '选择要配置 API Key 的模型预设',
      });
      if (!picked) {
        return;
      }
      profile = picked.profile;
    }

    await this.configureApiKeyForProfile(profile);
  }

  private async configureApiKeyForProfile(profile: ModelProfile): Promise<void> {
    const hasExisting = await this.options.secretStore.hasApiKey(profile.id);
    const value = await vscode.window.showInputBox({
      title: `设置 API Key · ${profile.label}`,
      prompt: hasExisting
        ? '输入新的 API Key 覆盖当前值；留空回车将删除已保存的 Key。'
        : 'API Key 将安全保存在 VS Code SecretStorage 中，不会写入 settings.json 或日志。',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'sk-... / AIza...',
    });
    if (value === undefined) {
      return;
    }
    await this.options.secretStore.setApiKey(profile.id, value);
    void vscode.window.showInformationMessage(
      value.trim()
        ? `已加密保存 "${profile.label}" 的 API Key。`
        : `已清除 "${profile.label}" 的 API Key。`,
    );
  }
}
