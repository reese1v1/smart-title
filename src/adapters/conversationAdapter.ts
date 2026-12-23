import * as crypto from 'node:crypto';
import type { AdapterStatus, ConversationSnapshot, ConversationTurn } from '../types';

export interface ConversationChangeEvent {
  reason: 'poll' | 'run-state-idle' | 'transcript' | 'manual';
  conversationIds?: string[];
}

export interface ConversationAdapter {
  getStatus(): AdapterStatus;
  listConversations(contextWindowTurns: number): Promise<ConversationSnapshot[]>;
  updateNativeTitle(conversationId: string, title: string): Promise<boolean>;
  onDidChange(listener: (event: ConversationChangeEvent) => void): { dispose(): void };
  refreshConfig(): void;
  start(): void;
  dispose(): void;
}

export interface ParsedTranscript {
  firstUserMessage?: string;
  turns: ConversationTurn[];
  turnCount: number;
  lastTimestamp?: number;
}

const BLOCK_TAG_PATTERNS = [
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
];

export function stripAntigravityTags(raw: string): string {
  let text = raw;
  const userReqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (userReqMatch) {
    text = userReqMatch[1];
  } else {
    text = text.replace(/<\/?USER_REQUEST>/gi, '');
  }
  for (const re of BLOCK_TAG_PATTERNS) {
    text = text.replace(re, '');
  }
  return text.replace(/\r\n/g, '\n').trim();
}

function truncateSnippet(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}…`;
}

export function deriveTitleFromText(text: string, maxChars = 48): string {
  const firstLine = stripAntigravityTags(text)
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return '新对话';
  }
  return truncateSnippet(firstLine, maxChars);
}

/**
 * Returns true only when the very first USER_INPUT line begins with the
 * temporary summarization marker (so normal chats mentioning the plugin
 * name or tag in later turns are never mistaken for temp chats).
 */
export function isTempTranscript(jsonlContent: string, promptMarker: string): boolean {
  const lines = jsonlContent.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
        const content = typeof entry.content === 'string' ? stripAntigravityTags(entry.content) : '';
        return content.startsWith(promptMarker);
      }
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Parses Antigravity's transcript.jsonl format into compact user/assistant turns.
 * Pure tool-call PLANNER_RESPONSE rows with empty content are ignored.
 */
export function parseTranscriptTurns(
  jsonlContent: string,
  maxTurns: number,
  maxCharsPerTurn = 600,
): ParsedTranscript {
  const allTurns: ConversationTurn[] = [];
  let firstUserMessage: string | undefined;
  let lastTimestamp: number | undefined;

  const lines = jsonlContent.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const createdAtRaw = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(createdAtRaw)) {
      lastTimestamp = lastTimestamp ? Math.max(lastTimestamp, createdAtRaw) : createdAtRaw;
    }

    const type = entry.type;
    const rawContent = typeof entry.content === 'string' ? entry.content : '';
    if (!rawContent) {
      continue;
    }

    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : undefined;

    if (type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const cleaned = stripAntigravityTags(rawContent);
      if (!cleaned) {
        continue;
      }
      if (!firstUserMessage) {
        firstUserMessage = truncateSnippet(cleaned, 120);
      }
      allTurns.push({
        role: 'user',
        text: truncateSnippet(cleaned, maxCharsPerTurn),
        createdAt: Number.isFinite(createdAtRaw) ? createdAtRaw : undefined,
        stepIndex,
      });
    } else if (type === 'PLANNER_RESPONSE' && entry.source === 'MODEL') {
      const cleaned = stripAntigravityTags(rawContent);
      if (!cleaned) {
        continue;
      }
      allTurns.push({
        role: 'assistant',
        text: truncateSnippet(cleaned, maxCharsPerTurn),
        createdAt: Number.isFinite(createdAtRaw) ? createdAtRaw : undefined,
        stepIndex,
      });
    }
  }

  // Convert maxTurns (user+assistant pairs) to message slice safely.
  const maxMessages = Math.max(1, maxTurns) * 2;
  const turns = allTurns.length > maxMessages ? allTurns.slice(-maxMessages) : allTurns;

  return {
    firstUserMessage,
    turns,
    turnCount: allTurns.length,
    lastTimestamp,
  };
}

/**
 * Computes a stable hash solely from message content / fallback summary.
 * Intentionally excludes annotations.title and updateTime so syncing an AI title
 * back to the native sidebar cannot trigger an infinite re-summarize loop.
 */
export function computeContentHash(turns: ConversationTurn[], fallbackSummary: string, turnCount = turns.length): string {
  const hash = crypto.createHash('sha256');
  if (turns.length > 0) {
    hash.update(`turns:${turnCount}\n`);
    for (const turn of turns) {
      hash.update(`${turn.role}:${turn.stepIndex ?? ''}:${turn.text}\n`);
    }
  } else {
    hash.update(`summary:${fallbackSummary.trim()}`);
  }
  return hash.digest('hex').slice(0, 16);
}
