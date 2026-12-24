import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_SYSTEM_PROMPT } from '../../src/summarizer/provider';
import type { ModelProfile } from '../../src/types';

export interface AppPluginSettings {
  autoSummarize: boolean;
  autoLockOnManualRename: boolean;
  debounceMs: number;
  maxTitleLength: number;
  includeStatusPrefix: boolean;
  customStageIcons: Record<string, string>;
  activeProfileId: string;
  modelProfiles: ModelProfile[];
  summaryPrompt: string;
  contextWindowTurns: number;
  temperature: number;
  maxTokens: number;
  requestTimeoutMs: number;
  syncToNativeTitle: boolean;
  pollIntervalMs: number;
  lsAddress: string;
  brainDir: string;
  agyCliPath: string;
}

interface PersistedSettingsFile {
  version: 1;
  settings: Partial<AppPluginSettings>;
  apiKeys?: Record<string, string>;
  lsCsrfToken?: string;
}

export const DEFAULT_MODEL_PROFILES: ModelProfile[] = [
  {
    id: 'agy-hydrogen-low',
    label: 'Gemini Hydrogen (Low) · agy 免 Key',
    provider: 'antigravity-cli',
    model: 'gemini-4-hydrogen-low',
  },
  {
    id: 'antigravity-flash-lite',
    label: 'Antigravity Flash Lite（免 Key）',
    provider: 'antigravity-ls',
    model: 'flash_lite',
  },
  {
    id: 'antigravity-flash',
    label: 'Antigravity Flash（免 Key）',
    provider: 'antigravity-ls',
    model: 'flash',
  },
  {
    id: 'antigravity-cli-default',
    label: 'Antigravity CLI 默认模型（免 Key）',
    provider: 'antigravity-cli',
    model: '',
  },
  {
    id: 'gemini-openai',
    label: 'Gemini 2.5 Flash (OpenAI 兼容)',
    provider: 'openai-compat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  {
    id: 'openai-mini',
    label: 'OpenAI GPT-4o mini',
    provider: 'openai-compat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    id: 'deepseek-chat',
    label: 'DeepSeek Chat',
    provider: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    id: 'ollama-local',
    label: 'Ollama 本地模型',
    provider: 'openai-compat',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
  },
];

export const DEFAULT_SETTINGS: AppPluginSettings = {
  autoSummarize: true,
  autoLockOnManualRename: true,
  debounceMs: 3000,
  maxTitleLength: 64,
  includeStatusPrefix: true,
  customStageIcons: {},
  activeProfileId: 'antigravity-flash-lite',
  modelProfiles: DEFAULT_MODEL_PROFILES,
  summaryPrompt: DEFAULT_SYSTEM_PROMPT,
  contextWindowTurns: 3,
  temperature: 0.2,
  maxTokens: 80,
  requestTimeoutMs: 25000,
  syncToNativeTitle: true,
  pollIntervalMs: 5000,
  lsAddress: '',
  brainDir: '',
  agyCliPath: '',
};

export class AppSettingsStore {
  private readonly filePath: string;
  private settings: AppPluginSettings = {
    ...DEFAULT_SETTINGS,
    modelProfiles: DEFAULT_MODEL_PROFILES.map((p) => ({ ...p })),
  };
  private apiKeys: Record<string, string> = {};
  private lsCsrfToken = '';
  private readonly cachedSecrets = new Set<string>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'settings.json');
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSettingsFile>;
      if (parsed.settings && typeof parsed.settings === 'object') {
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...parsed.settings,
          customStageIcons:
            parsed.settings.customStageIcons && typeof parsed.settings.customStageIcons === 'object'
              ? { ...parsed.settings.customStageIcons }
              : {},
          modelProfiles:
            Array.isArray(parsed.settings.modelProfiles) && parsed.settings.modelProfiles.length > 0
              ? parsed.settings.modelProfiles
              : DEFAULT_MODEL_PROFILES.map((p) => ({ ...p })),
        };
      }
      if (parsed.apiKeys && typeof parsed.apiKeys === 'object') {
        this.apiKeys = { ...parsed.apiKeys };
        for (const key of Object.values(this.apiKeys)) {
          if (key) {
            this.cachedSecrets.add(key);
          }
        }
      }
      if (typeof parsed.lsCsrfToken === 'string') {
        this.lsCsrfToken = parsed.lsCsrfToken;
        if (this.lsCsrfToken) {
          this.cachedSecrets.add(this.lsCsrfToken);
        }
      }
    } catch {
      // Keep defaults on corrupted settings file.
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: PersistedSettingsFile = {
      version: 1,
      settings: this.settings,
      apiKeys: this.apiKeys,
      lsCsrfToken: this.lsCsrfToken || undefined,
    };
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  reload(): void {
    this.load();
  }

  getSettings(): AppPluginSettings {
    return {
      ...this.settings,
      customStageIcons: { ...this.settings.customStageIcons },
      modelProfiles: this.settings.modelProfiles.map((p) => ({ ...p })),
    };
  }

  setCustomStageIcon(stageKey: string, icon: string): AppPluginSettings {
    const trimmed = icon.trim();
    const nextIcons = { ...this.settings.customStageIcons };
    if (!trimmed) {
      delete nextIcons[stageKey];
    } else {
      // Keep up to 4 Unicode code points so compound emojis (e.g. ⚙️) remain intact.
      nextIcons[stageKey] = Array.from(trimmed).slice(0, 4).join('');
    }
    this.settings.customStageIcons = nextIcons;
    this.save();
    return this.getSettings();
  }

  updateSettings(patch: Partial<AppPluginSettings>): AppPluginSettings {
    const next: AppPluginSettings = { ...this.settings };
    if (typeof patch.autoSummarize === 'boolean') next.autoSummarize = patch.autoSummarize;
    if (typeof patch.autoLockOnManualRename === 'boolean') next.autoLockOnManualRename = patch.autoLockOnManualRename;
    if (typeof patch.includeStatusPrefix === 'boolean') next.includeStatusPrefix = patch.includeStatusPrefix;
    if (typeof patch.syncToNativeTitle === 'boolean') next.syncToNativeTitle = patch.syncToNativeTitle;
    if (typeof patch.debounceMs === 'number' && Number.isFinite(patch.debounceMs)) {
      next.debounceMs = Math.max(500, Math.min(30000, Math.round(patch.debounceMs)));
    }
    if (typeof patch.maxTitleLength === 'number' && Number.isFinite(patch.maxTitleLength)) {
      next.maxTitleLength = Math.max(8, Math.min(80, Math.round(patch.maxTitleLength)));
    }
    if (typeof patch.contextWindowTurns === 'number' && Number.isFinite(patch.contextWindowTurns)) {
      next.contextWindowTurns = Math.max(1, Math.min(12, Math.round(patch.contextWindowTurns)));
    }
    if (typeof patch.temperature === 'number' && Number.isFinite(patch.temperature)) {
      next.temperature = Math.max(0, Math.min(1, patch.temperature));
    }
    if (typeof patch.maxTokens === 'number' && Number.isFinite(patch.maxTokens)) {
      next.maxTokens = Math.max(16, Math.min(512, Math.round(patch.maxTokens)));
    }
    if (typeof patch.requestTimeoutMs === 'number' && Number.isFinite(patch.requestTimeoutMs)) {
      next.requestTimeoutMs = Math.max(3000, Math.min(120000, Math.round(patch.requestTimeoutMs)));
    }
    if (typeof patch.pollIntervalMs === 'number' && Number.isFinite(patch.pollIntervalMs)) {
      next.pollIntervalMs = Math.max(2000, Math.min(60000, Math.round(patch.pollIntervalMs)));
    }
    if (typeof patch.activeProfileId === 'string') next.activeProfileId = patch.activeProfileId.trim();
    if (typeof patch.summaryPrompt === 'string') next.summaryPrompt = patch.summaryPrompt;
    if (typeof patch.lsAddress === 'string') next.lsAddress = patch.lsAddress.trim();
    if (typeof patch.brainDir === 'string') next.brainDir = patch.brainDir.trim();
    if (typeof patch.agyCliPath === 'string') next.agyCliPath = patch.agyCliPath.trim();
    if (Array.isArray(patch.modelProfiles)) next.modelProfiles = patch.modelProfiles;

    this.settings = next;
    this.save();
    return this.getSettings();
  }

  getActiveProfile(): ModelProfile | undefined {
    const { activeProfileId, modelProfiles } = this.settings;
    return modelProfiles.find((p) => p.id === activeProfileId) ?? modelProfiles[0];
  }

  upsertProfile(profile: ModelProfile): AppPluginSettings {
    const clean: ModelProfile = {
      id: profile.id.trim(),
      label: profile.label.trim(),
      provider: profile.provider,
      baseUrl: profile.baseUrl?.trim().replace(/\/+$/, ''),
      model: profile.model?.trim() ?? '',
    };
    const nextProfiles = [...this.settings.modelProfiles];
    const idx = nextProfiles.findIndex((p) => p.id === clean.id);
    if (idx >= 0) {
      nextProfiles[idx] = clean;
    } else {
      nextProfiles.push(clean);
    }
    this.settings.modelProfiles = nextProfiles;
    this.settings.activeProfileId = clean.id;
    this.save();
    return this.getSettings();
  }

  deleteProfile(profileId: string): AppPluginSettings {
    const remaining = this.settings.modelProfiles.filter((p) => p.id !== profileId);
    if (remaining.length === 0) {
      return this.getSettings();
    }
    this.settings.modelProfiles = remaining;
    delete this.apiKeys[profileId];
    if (this.settings.activeProfileId === profileId) {
      this.settings.activeProfileId = remaining[0].id;
    }
    this.save();
    return this.getSettings();
  }

  getApiKey(profileId: string): string | undefined {
    const key = this.apiKeys[profileId];
    if (key) {
      this.cachedSecrets.add(key);
    }
    return key;
  }

  hasApiKey(profileId: string): boolean {
    return Boolean(this.apiKeys[profileId]?.trim());
  }

  getApiKeyStatusMap(): Record<string, boolean> {
    const map: Record<string, boolean> = {};
    for (const profile of this.settings.modelProfiles) {
      map[profile.id] = this.hasApiKey(profile.id);
    }
    return map;
  }

  setApiKey(profileId: string, apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      delete this.apiKeys[profileId];
    } else {
      this.apiKeys[profileId] = trimmed;
      this.cachedSecrets.add(trimmed);
    }
    this.save();
  }

  getLsCsrfToken(): string | undefined {
    const token = this.lsCsrfToken?.trim();
    if (token) {
      this.cachedSecrets.add(token);
    }
    return token || undefined;
  }

  hasLsCsrfToken(): boolean {
    return Boolean(this.lsCsrfToken?.trim());
  }

  setLsCsrfToken(token: string): void {
    const trimmed = token.trim();
    this.lsCsrfToken = trimmed;
    if (trimmed) {
      this.cachedSecrets.add(trimmed);
    }
    this.save();
  }

  redact(text: string): string {
    let result = text;
    for (const secret of this.cachedSecrets) {
      if (secret.length >= 6) {
        result = result.split(secret).join('***');
      }
    }
    if (process.env.ANTIGRAVITY_CSRF_TOKEN && process.env.ANTIGRAVITY_CSRF_TOKEN.length >= 6) {
      result = result.split(process.env.ANTIGRAVITY_CSRF_TOKEN).join('***');
    }
    return result.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1***');
  }
}
