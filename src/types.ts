export type ProviderType = 'openai-compat' | 'host-lm' | 'antigravity-cli' | 'antigravity-ls';

export type RunState =
  | 'RUN_STATE_IDLE'
  | 'RUN_STATE_RUNNING'
  | 'RUN_STATE_CANCELLING'
  | 'UNKNOWN';

export interface ConversationMeta {
  conversationId: string;
  originalTitle: string;
  aiTitle?: string;
  customTitle?: string;
  isLocked: boolean;
  lastUpdatedAt: number;
  lastSummarizedAt?: number;
  lastSummarizedHash?: string;
  lastSummaryModel?: string;
}

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  createdAt?: number;
  stepIndex?: number;
}

export interface ConversationSnapshot {
  conversationId: string;
  originalTitle: string;
  nativeTitle?: string;
  projectId?: string;
  pinned?: boolean;
  archived?: boolean;
  runState: RunState;
  lastUpdatedAt: number;
  contentHash: string;
  firstUserMessage?: string;
  recentTurns: ConversationTurn[];
  turnCount: number;
  source: 'ls' | 'transcript';
}

export interface ModelProfile {
  id: string;
  label: string;
  provider: ProviderType;
  baseUrl?: string;
  model?: string;
}

export interface SummaryRequest {
  conversationId: string;
  currentTitle: string;
  originalTitle: string;
  recentTurns: ConversationTurn[];
  isFirstTurn: boolean;
  maxTitleLength: number;
  includeStatusPrefix: boolean;
  customStageIcons?: Record<string, string>;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SummaryUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface SummaryResult {
  title: string;
  rawTitle: string;
  model: string;
  usage?: SummaryUsage;
  durationMs: number;
}

export interface AdapterStatus {
  mode: 'ls+transcript' | 'ls-only' | 'transcript-only' | 'disconnected';
  lsConnected: boolean;
  lsAddress?: string;
  detail: string;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
