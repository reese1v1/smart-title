import * as vscode from 'vscode';
import type { ModelManager } from '../core/modelManager';
import type { TitleController } from '../core/titleController';
import type { SecretStore } from '../store/secretStore';
import type { ChatTreeProvider, ConversationTreeItem } from './chatTreeProvider';

export interface CommandDeps {
  context: vscode.ExtensionContext;
  controller: TitleController;
  treeProvider: ChatTreeProvider;
  modelManager: ModelManager;
  secretStore: SecretStore;
  outputChannel: vscode.OutputChannel;
  updateViewHeader: () => void;
  refreshAdapterConfig: () => void;
}

async function resolveConversationId(item?: ConversationTreeItem | string, controller?: TitleController): Promise<string | undefined> {
  if (typeof item === 'string') {
    return item;
  }
  if (item?.viewItem?.meta?.conversationId) {
    return item.viewItem.meta.conversationId;
  }
  if (!controller) {
    return undefined;
  }
  const items = controller.getItems();
  if (items.length === 0) {
    void vscode.window.showInformationMessage('当前没有可选的对话记录。');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    items.map((entry) => ({
      label: entry.displayTitle,
      description: entry.meta.isLocked ? '已锁定' : '',
      detail: entry.meta.originalTitle,
      id: entry.meta.conversationId,
    })),
    { placeHolder: '请选择一个对话' },
  );
  return picked?.id;
}

export function registerCommands(deps: CommandDeps): void {
  const { context, controller, treeProvider, modelManager, secretStore, outputChannel, updateViewHeader, refreshAdapterConfig } = deps;

  const syncFilterContext = () => {
    void vscode.commands.executeCommand('setContext', 'smartChatTitle.hasFilter', treeProvider.hasActiveFilter());
    updateViewHeader();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('smartChatTitle.refresh', async () => {
      await controller.refresh('manual');
      updateViewHeader();
    }),

    vscode.commands.registerCommand('smartChatTitle.switchModel', async () => {
      const picked = await modelManager.pickAndSwitchModel();
      if (picked) {
        outputChannel.appendLine(`[INFO] 已切换总结模型 -> ${picked.label} (${picked.model || picked.provider})`);
        updateViewHeader();
        treeProvider.refresh();
      }
    }),

    vscode.commands.registerCommand('smartChatTitle.toggleAutoSummarize', async () => {
      const config = vscode.workspace.getConfiguration('smartChatTitle');
      const next = !config.get<boolean>('autoSummarize', true);
      await config.update('autoSummarize', next, vscode.ConfigurationTarget.Global);
      updateViewHeader();
      void vscode.window.showInformationMessage(next ? '已恢复自动总结对话标题。' : '已暂停自动总结对话标题。');
    }),

    vscode.commands.registerCommand('smartChatTitle.filter', async () => {
      const value = await vscode.window.showInputBox({
        title: '搜索/筛选对话',
        prompt: '支持匹配自定义标题、AI 标题、原始首句或对话 ID（留空回车清除搜索）',
        value: treeProvider.getSearchQuery(),
        placeHolder: '例如：鉴权 / Schema / 401',
      });
      if (value === undefined) {
        return;
      }
      treeProvider.setSearchQuery(value);
      syncFilterContext();
    }),

    vscode.commands.registerCommand('smartChatTitle.clearFilter', () => {
      treeProvider.clearFilters();
      syncFilterContext();
    }),

    vscode.commands.registerCommand('smartChatTitle.toggleLockedOnly', () => {
      const enabled = treeProvider.toggleLockedOnly();
      syncFilterContext();
      void vscode.window.setStatusBarMessage(enabled ? 'Smart Chats: 仅显示已锁定对话' : 'Smart Chats: 显示全部对话', 2500);
    }),

    vscode.commands.registerCommand('smartChatTitle.rename', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      const item = controller.getItem(conversationId);
      if (!item) {
        return;
      }
      const value = await vscode.window.showInputBox({
        title: '重命名对话标题',
        prompt: '输入新标题后将保存为自定义标题（若开启 autoLockOnManualRename 将自动锁定）。留空确认可清除自定义标题。',
        value: item.displayTitle,
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        return;
      }
      if (!value.trim()) {
        await controller.rename(conversationId, '');
        void vscode.window.showInformationMessage('已清除自定义标题，恢复显示 AI/原始标题。');
        return;
      }
      const updated = await controller.rename(conversationId, value);
      if (updated?.isLocked) {
        void vscode.window.setStatusBarMessage(`已重命名并自动锁定：${value.trim()}`, 3000);
      }
    }),

    vscode.commands.registerCommand('smartChatTitle.lock', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      await controller.setLocked(conversationId, true);
    }),

    vscode.commands.registerCommand('smartChatTitle.unlock', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      await controller.setLocked(conversationId, false);
    }),

    vscode.commands.registerCommand('smartChatTitle.resummarize', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      const item = controller.getItem(conversationId);
      if (!item) {
        return;
      }
      if (item.meta.isLocked) {
        const choice = await vscode.window.showWarningMessage(
          `对话“${item.displayTitle}”当前已锁定。是否临时覆盖并重新总结？`,
          { modal: true },
          '临时覆盖并总结',
          '解锁并重新总结',
        );
        if (!choice) {
          return;
        }
        if (choice === '解锁并重新总结') {
          await controller.setLocked(conversationId, false);
          await controller.resummarizeNow(conversationId, { allowWhileLocked: false });
          return;
        }
        await controller.resummarizeNow(conversationId, { allowWhileLocked: true });
        return;
      }
      await controller.resummarizeNow(conversationId);
    }),

    vscode.commands.registerCommand('smartChatTitle.restoreOriginal', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      await controller.restoreOriginal(conversationId);
      void vscode.window.setStatusBarMessage('已恢复为原始首句标题', 2500);
    }),

    vscode.commands.registerCommand('smartChatTitle.openConversation', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      const item = controller.getItem(conversationId);
      if (!item) {
        return;
      }
      await vscode.env.clipboard.writeText(item.displayTitle);
      const allCommands = await vscode.commands.getCommands(true);
      if (allCommands.includes('antigravity.searchConversations')) {
        await vscode.commands.executeCommand('antigravity.searchConversations');
        void vscode.window.setStatusBarMessage('已复制标题并打开对话搜索框，粘贴即可定位', 3500);
      } else {
        void vscode.window.showInformationMessage(`当前宿主未公开直跳命令，已复制标题：${item.displayTitle}`);
      }
    }),

    vscode.commands.registerCommand('smartChatTitle.copyTitle', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      const item = controller.getItem(conversationId);
      if (!item) {
        return;
      }
      await vscode.env.clipboard.writeText(item.displayTitle);
      void vscode.window.setStatusBarMessage(`已复制标题：${item.displayTitle}`, 2500);
    }),

    vscode.commands.registerCommand('smartChatTitle.copyId', async (arg?: ConversationTreeItem | string) => {
      const conversationId = await resolveConversationId(arg, controller);
      if (!conversationId) {
        return;
      }
      await vscode.env.clipboard.writeText(conversationId);
      void vscode.window.setStatusBarMessage(`已复制对话 ID：${conversationId}`, 2500);
    }),

    vscode.commands.registerCommand('smartChatTitle.addCustomModel', async () => {
      const added = await modelManager.addCustomModel();
      if (added) {
        outputChannel.appendLine(`[INFO] 已添加并切换模型 -> ${added.label} (${added.provider}:${added.model || 'default'})`);
        updateViewHeader();
        treeProvider.refresh();
      }
    }),

    vscode.commands.registerCommand('smartChatTitle.configureApiKey', async () => {
      await modelManager.configureApiKey();
    }),

    vscode.commands.registerCommand('smartChatTitle.configureLsConnection', async () => {
      const config = vscode.workspace.getConfiguration('smartChatTitle');
      const currentAddr = config.get<string>('lsAddress', '');
      const address = await vscode.window.showInputBox({
        title: '配置 Antigravity Language Server 地址',
        prompt: '输入 host:port（如 localhost:2698）。留空表示自动读取环境变量 ANTIGRAVITY_LS_ADDRESS。',
        value: currentAddr,
        ignoreFocusOut: true,
        placeHolder: 'localhost:2698',
      });
      if (address === undefined) {
        return;
      }
      await config.update('lsAddress', address.trim(), vscode.ConfigurationTarget.Global);

      const token = await vscode.window.showInputBox({
        title: '配置 Antigravity CSRF Token（加密存储在 SecretStorage）',
        prompt: '留空回车表示清除已保存的 Token（自动回退到环境变量 ANTIGRAVITY_CSRF_TOKEN）。',
        password: true,
        ignoreFocusOut: true,
      });
      if (token !== undefined) {
        await secretStore.setLsCsrfToken(token);
      }

      refreshAdapterConfig();
      await controller.refresh('manual');
      updateViewHeader();
    }),

    vscode.commands.registerCommand('smartChatTitle.openLogs', () => {
      outputChannel.show(true);
    }),
  );
}
