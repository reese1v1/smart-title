import * as vscode from 'vscode';
import type { ConversationViewItem, TitleController } from '../core/titleController';
import type { AdapterStatus } from '../types';

export class ConversationTreeItem extends vscode.TreeItem {
  constructor(public readonly viewItem: ConversationViewItem) {
    super(viewItem.displayTitle, vscode.TreeItemCollapsibleState.None);

    const { meta, snapshot, isSummarizing } = viewItem;
    this.id = meta.conversationId;
    this.contextValue = meta.isLocked ? 'conversation:locked' : 'conversation:unlocked';

    if (isSummarizing) {
      this.iconPath = new vscode.ThemeIcon('loading~spin');
    } else if (meta.isLocked) {
      this.iconPath = new vscode.ThemeIcon('lock', new vscode.ThemeColor('charts.yellow'));
    } else if (snapshot.runState === 'RUN_STATE_RUNNING') {
      this.iconPath = new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.blue'));
    } else if (meta.aiTitle) {
      this.iconPath = new vscode.ThemeIcon('sparkle');
    } else {
      this.iconPath = new vscode.ThemeIcon('comment-discussion');
    }

    const descParts: string[] = [];
    if (isSummarizing) {
      descParts.push('总结中...');
    } else if (snapshot.runState === 'RUN_STATE_RUNNING') {
      descParts.push('运行中');
    }
    if (meta.isLocked) {
      descParts.push('已锁定');
    }
    if (snapshot.pinned) {
      descParts.push('置顶');
    }
    descParts.push(formatRelativeTime(meta.lastUpdatedAt));
    this.description = descParts.join(' · ');

    this.tooltip = buildTooltip(viewItem);
    this.command = {
      command: 'smartChatTitle.openConversation',
      title: '打开/定位对话',
      arguments: [this],
    };
  }
}

export class ChatTreeProvider implements vscode.TreeDataProvider<ConversationTreeItem> {
  private readonly emitter = new vscode.EventEmitter<ConversationTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;

  private searchQuery = '';
  private lockedOnly = false;

  constructor(
    private readonly controller: TitleController,
    private readonly getAdapterStatus: () => AdapterStatus,
    private readonly getModelLabel: () => string,
    private readonly isAutoSummarizeEnabled: () => boolean,
  ) {}

  getSearchQuery(): string {
    return this.searchQuery;
  }

  isLockedOnly(): boolean {
    return this.lockedOnly;
  }

  hasActiveFilter(): boolean {
    return Boolean(this.searchQuery.trim()) || this.lockedOnly;
  }

  setSearchQuery(query: string): void {
    this.searchQuery = query.trim();
    this.refresh();
  }

  toggleLockedOnly(): boolean {
    this.lockedOnly = !this.lockedOnly;
    this.refresh();
    return this.lockedOnly;
  }

  clearFilters(): void {
    this.searchQuery = '';
    this.lockedOnly = false;
    this.refresh();
  }

  refresh(): void {
    this.emitter.fire();
  }

  buildViewDescription(): string {
    const auto = this.isAutoSummarizeEnabled() ? '自动' : '已暂停';
    const model = this.getModelLabel();
    const filterTags: string[] = [];
    if (this.lockedOnly) {
      filterTags.push('仅锁定');
    }
    if (this.searchQuery) {
      filterTags.push(`"${this.searchQuery}"`);
    }
    const status = this.getAdapterStatus();
    const modeTag = status.lsConnected ? 'LS同步' : status.mode === 'transcript-only' ? '离线' : '未连接';
    return [auto, model, modeTag, ...filterTags].join(' · ');
  }

  getTreeItem(element: ConversationTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): ConversationTreeItem[] {
    const items = this.controller.getItems();
    const q = this.searchQuery.toLowerCase();

    const filtered = items.filter((item) => {
      if (this.lockedOnly && !item.meta.isLocked) {
        return false;
      }
      if (!q) {
        return true;
      }
      const haystack = [
        item.displayTitle,
        item.meta.customTitle ?? '',
        item.meta.aiTitle ?? '',
        item.meta.originalTitle,
        item.meta.conversationId,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });

    return filtered.map((item) => new ConversationTreeItem(item));
  }
}

function buildTooltip(viewItem: ConversationViewItem): vscode.MarkdownString {
  const { meta, snapshot, displayTitle } = viewItem;
  const lines = [
    `**${escapeMarkdown(displayTitle)}**`,
    '',
    `- **状态**: ${meta.isLocked ? '🔒 已锁定（跳过自动总结）' : '🔓 自动更新启用'}`,
    `- **原始首句**: ${escapeMarkdown(meta.originalTitle)}`,
  ];
  if (meta.customTitle) {
    lines.push(`- **自定义标题**: ${escapeMarkdown(meta.customTitle)}`);
  }
  if (meta.aiTitle) {
    lines.push(`- **AI 总结标题**: ${escapeMarkdown(meta.aiTitle)}`);
  }
  if (meta.lastSummaryModel) {
    lines.push(`- **总结模型**: \`${meta.lastSummaryModel}\``);
  }
  lines.push(`- **最近更新**: ${formatDateTime(meta.lastUpdatedAt)}`);
  if (meta.lastSummarizedAt) {
    lines.push(`- **最近总结**: ${formatDateTime(meta.lastSummarizedAt)}`);
  }
  lines.push(`- **数据源**: ${snapshot.source === 'ls' ? 'Antigravity ConversationService' : '本地 transcript.jsonl'}`);
  lines.push(`- **对话 ID**: \`${meta.conversationId}\``);

  const md = new vscode.MarkdownString(lines.join('\n'));
  md.isTrusted = false;
  return md;
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+\-.!|])/g, '\\$1');
}

function formatDateTime(ms: number): string {
  const date = new Date(ms);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatRelativeTime(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) {
    return '刚刚';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}分钟前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour}小时前`;
  }
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}
