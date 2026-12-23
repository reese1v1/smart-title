import type { ModelProfile, SummaryRequest, SummaryResult } from '../types';

export interface SummarizerProvider {
  readonly id: string;
  readonly modelLabel: string;
  summarize(request: SummaryRequest): Promise<SummaryResult>;
}

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export type TitleStage =
  | 'chat'
  | 'brainstorm'
  | 'design'
  | 'coding'
  | 'debugging'
  | 'verifying'
  | 'done'
  | 'pending'
  | 'docs'
  | 'ops';

export interface StageIconDefinition {
  key: TitleStage;
  icon: string;
  label: string;
  aliases: readonly string[];
}

/**
 * Fixed, plugin-owned stage -> icon mapping.
 * Models MUST choose a stage label (never arbitrary emojis); the plugin
 * deterministically renders the corresponding icon.
 */
export const STAGE_ICON_DEFS: readonly StageIconDefinition[] = [
  { key: 'brainstorm', icon: '💡', label: '构思', aliases: ['brainstorm', 'idea', 'ideation', 'explore', '构思', '头脑风暴', '探索', '调研'] },
  { key: 'design', icon: '📐', label: '设计', aliases: ['design', 'arch', 'architecture', 'plan', 'spec', '设计', '规划', '方案', '架构'] },
  { key: 'coding', icon: '💻', label: '编码', aliases: ['coding', 'code', 'dev', 'implement', 'build', 'refactor', '编码', '开发', '实现', '重构', '进行中'] },
  { key: 'debugging', icon: '🐛', label: '排查', aliases: ['debugging', 'debug', 'bug', 'fix', 'investigate', 'triage', '排查', '排查中', '调试', '修复', '定位'] },
  { key: 'verifying', icon: '🧪', label: '验证', aliases: ['verifying', 'verify', 'test', 'testing', 'review', 'audit', 'qa', '验证', '测试', '评审', '检查', '回归'] },
  { key: 'done', icon: '✅', label: '完成', aliases: ['done', 'completed', 'complete', 'finished', 'shipped', '完成', '已完成', '已交付', '通过'] },
  { key: 'pending', icon: '⏳', label: '待确认', aliases: ['pending', 'waiting', 'confirm', 'blocked', 'paused', '待确认', '等待', '阻塞', '暂停', '已阻塞'] },
  { key: 'docs', icon: '📝', label: '文档', aliases: ['docs', 'doc', 'writing', 'notes', 'summary', '文档', '记录', '总结', '交接', '笔记'] },
  { key: 'ops', icon: '⚙️', label: '配置', aliases: ['ops', 'config', 'setup', 'deploy', 'install', 'env', '配置', '部署', '安装', '运维', '环境'] },
  { key: 'chat', icon: '💬', label: '日常对话', aliases: ['chat', 'daily', 'general', 'ask', 'talk', '日常对话', '日常', '对话', '问答', '闲聊', '咨询'] },
] as const;

const STAGE_BY_KEY = new Map<TitleStage, StageIconDefinition>(STAGE_ICON_DEFS.map((d) => [d.key, d]));

const STAGE_ALIAS_MAP = new Map<string, TitleStage>();
for (const def of STAGE_ICON_DEFS) {
  STAGE_ALIAS_MAP.set(def.key.toLowerCase(), def.key);
  STAGE_ALIAS_MAP.set(def.label.toLowerCase(), def.key);
  for (const alias of def.aliases) {
    STAGE_ALIAS_MAP.set(alias.toLowerCase(), def.key);
  }
}

export const DEFAULT_SYSTEM_PROMPT =
  '你是一个对话标题总结助手。请根据当前标题与最新几轮对话内容，输出一个简洁、可扫读的最新状态标题。格式要求：输出“[阶段] 主题 · 最新状态/阶段”（中文 8~18 字，英文 4~8 词）；只输出这一行文本，不要引号、不要“标题：”前缀、不要 Markdown 标记、不要换行、不要自行输出任何 Emoji。';

const LEADING_EMOJI_RE = /^(?:[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]+\s*)+/u;
const ANY_EMOJI_RE = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]+/gu;
const LEADING_TAG_RE = /^\[([^\[\]]{1,12})\]\s*/;

export function resolveStageKey(raw?: string): TitleStage | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const exact = STAGE_ALIAS_MAP.get(normalized);
  if (exact) {
    return exact;
  }
  for (const def of STAGE_ICON_DEFS) {
    if (def.icon === raw.trim()) {
      return def.key;
    }
  }
  return undefined;
}

export function getStageIcon(stage: TitleStage, customIcons?: Record<string, string>): string {
  const custom = customIcons?.[stage]?.trim();
  if (custom) {
    return custom;
  }
  return STAGE_BY_KEY.get(stage)?.icon ?? '💬';
}

export function getStageLabel(stage: TitleStage): string {
  return STAGE_BY_KEY.get(stage)?.label ?? '日常对话';
}

export function inferStageFromText(text: string): TitleStage {
  const lower = text.toLowerCase();
  if (/(已完成|完成|已交付|全部通过|已解决|已修复并验证|done\b|completed\b|shipped\b)/.test(lower)) return 'done';
  if (/(待确认|等待确认|阻塞|待定|paused\b|pending\b|blocked\b)/.test(lower)) return 'pending';
  if (/(排查|调试|报错|异常|故障|bug\b|debug|error|fix\b|401|500|404)/.test(lower)) return 'debugging';
  if (/(验证|测试|评审|回归|单测|test|verify|review|audit)/.test(lower)) return 'verifying';
  if (/(构思|头脑风暴|灵感|探索|脑暴|brainstorm|idea|explore)/.test(lower)) return 'brainstorm';
  if (/(设计|架构|方案|规划|评审方案|schema|design|arch|plan|spec)/.test(lower)) return 'design';
  if (/(文档|总结|交接|说明|readme|doc|summary|handoff)/.test(lower)) return 'docs';
  if (/(部署|安装|配置|打包|发布|环境|deploy|install|config|setup|vsix)/.test(lower)) return 'ops';
  if (/(编码|实现|开发|重构|代码|编写|新增|优化|coding|implement|refactor|build)/.test(lower)) return 'coding';
  return 'chat';
}

export function buildSummaryMessages(request: SummaryRequest): ChatMessage[] {
  const allowedTags = STAGE_ICON_DEFS.map((d) => `[${d.label}]`).join('、');
  const statusRule = request.includeStatusPrefix
    ? `\n必须在开头使用且仅使用以下固定阶段标签之一：${allowedTags}。禁止输出任何 Emoji 或自造标签，图标会由插件按阶段自动映射。`
    : '\n不要添加任何状态标签前缀或 Emoji。';

  const systemContent = `${(request.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim()}${statusRule}`;

  const turnLines = request.recentTurns.map((turn) => {
    const label = turn.role === 'user' ? '用户' : '助手';
    return `${label}: ${turn.text}`;
  });

  const userParts: string[] = [];
  if (request.isFirstTurn) {
    userParts.push('这是新对话的首轮，请生成简洁的初始标题。');
  } else {
    userParts.push(`当前标题: ${request.currentTitle}`);
    userParts.push(`原始首句: ${request.originalTitle}`);
    userParts.push('请结合最新对话进展，更新标题以反映当前主题与最新阶段（若主题未变但进入新阶段，请更新阶段标签与状态描述）。');
  }

  if (turnLines.length > 0) {
    userParts.push('');
    userParts.push('最近对话片段:');
    userParts.push(turnLines.join('\n'));
  }

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userParts.join('\n') },
  ];
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) {
    return text;
  }
  return chars.slice(0, maxCodePoints).join('').trim();
}

/**
 * Cleans raw LLM/agent output into a safe single-line title within maxLength.
 * Strips all model-generated emojis, resolves a canonical stage, and
 * deterministically prepends the plugin's fixed icon when includeStatusPrefix=true.
 */
export function sanitizeTitle(
  raw: string,
  maxLength: number,
  includeStatusPrefix = true,
  explicitStage?: string,
  customIcons?: Record<string, string>,
): string {
  const limit = Math.max(4, maxLength);
  let title = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';

  // Remove common prefixes and markdown decorations.
  title = title
    .replace(/^(标题|新标题|对话标题|总结标题|Title|Summary)\s*[:：]\s*/i, '')
    .replace(/^#+\s*/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/[`*_~]+/g, '')
    .trim();

  // Strip surrounding quotes / CJK brackets used as quotes.
  title = title.replace(/^["'“”‘’《「『]+|["'“”‘’》」』]+$/g, '').trim();

  // Detect any leading icon belonging to our fixed/custom map before stripping emojis.
  let detectedStage: TitleStage | undefined = resolveStageKey(explicitStage);
  if (!detectedStage) {
    const firstToken = title.match(LEADING_EMOJI_RE)?.[0]?.trim();
    if (firstToken) {
      for (const def of STAGE_ICON_DEFS) {
        const customIcon = customIcons?.[def.key]?.trim();
        if ((customIcon && firstToken.startsWith(customIcon)) || firstToken.startsWith(def.icon)) {
          detectedStage = def.key;
          break;
        }
      }
    }
  }

  // Strip all arbitrary/model-emitted emojis so only the plugin's fixed mapping is ever shown.
  title = title.replace(ANY_EMOJI_RE, '').trim();

  // Extract optional leading [stage] bracket tag.
  const tagMatch = title.match(LEADING_TAG_RE);
  if (tagMatch) {
    const matchedStage = resolveStageKey(tagMatch[1]);
    if (matchedStage) {
      if (!detectedStage) {
        detectedStage = matchedStage;
      }
      title = title.slice(tagMatch[0].length).trim();
    } else if (!includeStatusPrefix) {
      title = title.slice(tagMatch[0].length).trim();
    }
  }

  // Collapse repeated whitespace and trailing sentence punctuation.
  title = title.replace(/\s+/g, ' ').replace(/[。；;，,！!]+$/g, '').trim();

  if (!title) {
    return '';
  }

  if (!includeStatusPrefix) {
    return truncateCodePoints(title, limit);
  }

  const stage = detectedStage ?? inferStageFromText(title);
  const icon = getStageIcon(stage, customIcons);
  const prefix = `${icon} `;
  const prefixLen = Array.from(prefix).length;
  const bodyLimit = Math.max(2, limit - prefixLen);
  const body = truncateCodePoints(title, bodyLimit);
  return `${prefix}${body}`;
}

export function isLocalBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) {
    return false;
  }
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(baseUrl.trim());
}

export function formatModelBadge(profile: ModelProfile): string {
  if (profile.provider === 'host-lm') {
    return profile.model ? `host-lm:${profile.model}` : 'host-lm';
  }
  if (profile.provider === 'antigravity-cli') {
    return profile.model ? `agy:${profile.model}` : 'agy:default';
  }
  if (profile.provider === 'antigravity-ls') {
    return profile.model ? `antigravity:${profile.model}` : 'antigravity:flash_lite';
  }
  return profile.model?.trim() || profile.label;
}
