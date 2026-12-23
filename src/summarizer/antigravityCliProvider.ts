import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ModelProfile, SummaryRequest, SummaryResult } from '../types';
import { buildSummaryMessages, sanitizeTitle, type SummarizerProvider } from './provider';

export interface DiscoveredAgyModel {
  id: string;
  label: string;
  detail?: string;
}

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function resolveAgyBinary(configuredPath?: string): string | undefined {
  const manual = configuredPath?.trim();
  if (manual) {
    return manual;
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
      candidates.push(path.join(localAppData, 'Programs', 'agy', 'agy.exe'));
    }
  } else {
    const home = process.env.HOME;
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'agy'));
      candidates.push(path.join(home, '.agy', 'bin', 'agy'));
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  return undefined;
}

function getAgyExecutable(configuredPath?: string): string {
  return resolveAgyBinary(configuredPath) ?? (process.platform === 'win32' ? 'agy.exe' : 'agy');
}

function runAgyCommand(
  executable: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        timeout: Math.max(3000, timeoutMs),
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            reject(new Error(`未找到 Antigravity CLI (${executable})。请先安装 agy 或在设置 smartChatTitle.agyCliPath 中指定路径，或改用「Antigravity 会话服务」预设。`));
            return;
          }
          const detail = stderr?.trim() || err.message;
          reject(new Error(`agy 执行失败: ${detail.slice(0, 240)}`));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    child.stdin?.end();
  });
}

/**
 * Parses `agy models` plain-text output into model IDs and labels.
 */
export function parseAgyModelsOutput(stdout: string): DiscoveredAgyModel[] {
  const cleaned = stdout.replace(ANSI_PATTERN, '');
  const lines = cleaned.split(/\r?\n/);
  const models: DiscoveredAgyModel[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    // Skip table borders, common headers, or progress lines (e.g. "Fetching available models...")
    if (
      /^[\s\-=+│|─━]+$/.test(line) ||
      /^(MODEL|ID|NAME|AVAILABLE\s+MODELS|FETCHING\b|LOADING\b)/i.test(line) ||
      /\.{3}$/.test(line)
    ) {
      continue;
    }
    const stripped = line.replace(/^[*•\-]\s*/, '').trim();
    const parts = stripped.split(/\s{2,}|\t+|\s+-\s+|\s+—\s+/);
    let id = '';
    let label = '';
    let detail: string | undefined;

    if (parts.length >= 2) {
      id = parts[0].trim();
      label = parts[1].trim() || id;
      detail = parts.slice(2).join(' · ').trim() || undefined;
    } else {
      const firstSpace = stripped.indexOf(' ');
      if (firstSpace > 0) {
        id = stripped.slice(0, firstSpace).trim();
        label = stripped.slice(firstSpace + 1).trim();
      } else {
        id = stripped;
        label = stripped;
      }
    }

    // Ignore prose lines or invalid slugs containing colons/quotes
    if (!id || !/^[a-zA-Z0-9._:/-]+$/.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    models.push({ id, label: label || id, detail });
  }

  return models;
}

export async function listAgyModels(configuredPath?: string, timeoutMs = 15000): Promise<DiscoveredAgyModel[]> {
  const executable = getAgyExecutable(configuredPath);
  const { stdout } = await runAgyCommand(executable, ['models'], timeoutMs);
  return parseAgyModelsOutput(stdout);
}

export class AntigravityCliProvider implements SummarizerProvider {
  readonly id: string;
  readonly modelLabel: string;

  constructor(
    private readonly profile: ModelProfile,
    private readonly getAgyCliPath: () => string | undefined,
  ) {
    this.id = profile.id;
    this.modelLabel = profile.model?.trim() ? `agy:${profile.model.trim()}` : 'agy:default';
  }

  async summarize(request: SummaryRequest): Promise<SummaryResult> {
    const executable = getAgyExecutable(this.getAgyCliPath());
    const model = this.profile.model?.trim();
    const promptMessages = buildSummaryMessages(request);
    const combinedPrompt = promptMessages.map((m) => m.content).join('\n\n');

    const args = ['-p', combinedPrompt];
    if (model) {
      args.push('--model', model);
    }

    const startedAt = Date.now();
    const { stdout } = await runAgyCommand(executable, args, Math.max(45000, request.timeoutMs), request.signal);
    const rawTitle = stdout.replace(ANSI_PATTERN, '').trim();
    const cleaned = sanitizeTitle(
      rawTitle,
      request.maxTitleLength,
      request.includeStatusPrefix,
      undefined,
      request.customStageIcons,
    );
    if (!cleaned) {
      throw new Error('Antigravity CLI 返回了空标题');
    }

    return {
      title: cleaned,
      rawTitle,
      model: this.modelLabel,
      durationMs: Date.now() - startedAt,
    };
  }
}
