import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ModelProfile, SummaryRequest, SummaryResult } from '../types';
import { TEMP_PROMPT_MARKER } from './antigravityLsProvider';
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

export type AgyExecErrorLike = Omit<NodeJS.ErrnoException, 'code'> & {
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  code?: string | number | null;
};

export function formatAgyExecError(
  err: AgyExecErrorLike,
  stdout?: string,
  stderr?: string,
): string {
  const errStderr = stderr?.trim();
  const errStdout = stdout?.trim();
  const parts: string[] = [];

  if (err.killed) {
    parts.push('执行超时被终止');
  }
  if (err.signal) {
    parts.push(`signal=${err.signal}`);
  }
  if (err.code !== undefined && err.code !== null && err.code !== '') {
    parts.push(`code=${String(err.code)}`);
  }

  const output = errStderr || errStdout;
  if (output) {
    const snippet = output.length > 240 ? `${output.slice(0, 240)}…` : output;
    parts.push(snippet);
  } else if (err.message) {
    // Strip verbose `Command failed: ... -p <prompt>` payload so real failure clues are not truncated away.
    const compact = err.message.replace(/^Command failed:\s*[\s\S]*$/i, '命令非零退出（无 stderr/stdout 输出）');
    parts.push(compact.slice(0, 240));
  }

  return `agy 执行失败: ${parts.join(' | ') || '未知错误'}`;
}

export function buildAgySummaryPrompt(request: SummaryRequest): string {
  const promptMessages = buildSummaryMessages(request);
  return [
    TEMP_PROMPT_MARKER,
    ...promptMessages.map((m) => m.content),
    '',
    '重要约束：不要调用任何工具，直接用纯文本输出最终标题。',
  ].join('\n\n');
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
        env: {
          ...process.env,
          SMART_CHAT_TITLE_INTERNAL: '1',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            reject(new Error(`未找到 Antigravity CLI (${executable})。请先安装 agy 或在设置 smartChatTitle.agyCliPath 中指定路径，或改用「Antigravity 会话服务」预设。`));
            return;
          }
          reject(new Error(formatAgyExecError(err as AgyExecErrorLike, stdout, stderr)));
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
    const combinedPrompt = buildAgySummaryPrompt(request);

    const args = ['-p', combinedPrompt, '--disable-slash-commands'];
    if (model) {
      args.push('--model', model);
    }

    const startedAt = Date.now();
    const { stdout } = await runAgyCommand(executable, args, Math.max(60000, request.timeoutMs), request.signal);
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
