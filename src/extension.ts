import * as vscode from 'vscode';
import { AntigravityAdapter } from './adapters/antigravityAdapter';
import { ModelManager } from './core/modelManager';
import { TitleController, type TitleControllerConfig } from './core/titleController';
import { MetadataStore } from './store/metadataStore';
import { SecretStore } from './store/secretStore';
import { DEFAULT_SYSTEM_PROMPT } from './summarizer/provider';
import type { Logger } from './types';
import { ChatTreeProvider } from './ui/chatTreeProvider';
import { registerCommands } from './ui/commands';

function readControllerConfig(): TitleControllerConfig {
  const cfg = vscode.workspace.getConfiguration('smartChatTitle');
  return {
    autoSummarize: cfg.get<boolean>('autoSummarize', true),
    autoLockOnManualRename: cfg.get<boolean>('autoLockOnManualRename', true),
    debounceMs: cfg.get<number>('debounceMs', 3000),
    maxTitleLength: cfg.get<number>('maxTitleLength', 24),
    includeStatusPrefix: cfg.get<boolean>('includeStatusPrefix', true),
    summaryPrompt: cfg.get<string>('summaryPrompt', DEFAULT_SYSTEM_PROMPT),
    contextWindowTurns: cfg.get<number>('contextWindowTurns', 3),
    temperature: cfg.get<number>('temperature', 0.2),
    maxTokens: cfg.get<number>('maxTokens', 80),
    requestTimeoutMs: cfg.get<number>('requestTimeoutMs', 20000),
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('Smart Chat Title');
  const secretStore = new SecretStore(context.secrets);
  const store = new MetadataStore(context.globalStorageUri.fsPath);
  const modelManager = new ModelManager({
    secretStore,
    getLsAddress: () => vscode.workspace.getConfiguration('smartChatTitle').get<string>('lsAddress', ''),
    getLsCsrfToken: () => secretStore.getLsCsrfToken(),
    getBrainDir: () => vscode.workspace.getConfiguration('smartChatTitle').get<string>('brainDir', ''),
    getAgyCliPath: () => vscode.workspace.getConfiguration('smartChatTitle').get<string>('agyCliPath', ''),
  });

  const formatLog = (level: string, message: string): string =>
    `[${new Date().toISOString()}] [${level}] ${secretStore.redact(message)}`;

  const logger: Logger = {
    info: (message) => outputChannel.appendLine(formatLog('INFO', message)),
    warn: (message) => outputChannel.appendLine(formatLog('WARN', message)),
    error: (message) => outputChannel.appendLine(formatLog('ERROR', message)),
  };

  const adapter = new AntigravityAdapter({
    getLsAddress: () => vscode.workspace.getConfiguration('smartChatTitle').get<string>('lsAddress', ''),
    getLsCsrfToken: () => secretStore.getLsCsrfToken(),
    getBrainDir: () => vscode.workspace.getConfiguration('smartChatTitle').get<string>('brainDir', ''),
    getPollIntervalMs: () => vscode.workspace.getConfiguration('smartChatTitle').get<number>('pollIntervalMs', 5000),
    getSyncToNativeTitle: () => vscode.workspace.getConfiguration('smartChatTitle').get<boolean>('syncToNativeTitle', true),
    logger,
  });

  const controller = new TitleController({
    adapter,
    store,
    getConfig: readControllerConfig,
    getProvider: () => modelManager.getActiveProvider(),
    logger,
    redact: (text) => secretStore.redact(text),
    concurrency: 2,
  });

  const treeProvider = new ChatTreeProvider(
    controller,
    () => adapter.getStatus(),
    () => modelManager.getActiveModelLabel(),
    () => readControllerConfig().autoSummarize,
  );

  const treeView = vscode.window.createTreeView('smartChatTitle.conversations', {
    treeDataProvider: treeProvider,
    showCollapseAll: false,
  });

  const updateViewHeader = () => {
    treeView.description = treeProvider.buildViewDescription();
  };

  context.subscriptions.push(
    outputChannel,
    treeView,
    controller.onDidChange(() => {
      treeProvider.refresh();
      updateViewHeader();
    }),
    adapter.onDidChange((event) => {
      void controller.refresh(event.reason, event.conversationIds);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('smartChatTitle')) {
        adapter.refreshConfig();
        updateViewHeader();
        treeProvider.refresh();
      }
    }),
    { dispose: () => controller.dispose() },
    { dispose: () => adapter.dispose() },
  );

  registerCommands({
    context,
    controller,
    treeProvider,
    modelManager,
    secretStore,
    outputChannel,
    updateViewHeader,
    refreshAdapterConfig: () => adapter.refreshConfig(),
  });

  logger.info('Smart Chat Title 已激活');
  await controller.refresh('manual');
  updateViewHeader();
  logger.info(`数据源状态: ${adapter.getStatus().detail}`);
  adapter.start();
}

export function deactivate(): void {
  // Disposed via context.subscriptions
}
