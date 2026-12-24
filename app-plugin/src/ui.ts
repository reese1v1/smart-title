import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface ProfileView {
  id: string;
  label: string;
  provider: 'antigravity-ls' | 'antigravity-cli' | 'openai-compat' | 'host-lm';
  baseUrl?: string;
  model?: string;
  badge: string;
  isLocal: boolean;
  hasApiKey: boolean;
}

interface ConversationItemView {
  conversationId: string;
  displayTitle: string;
  originalTitle: string;
  aiTitle: string | null;
  customTitle: string | null;
  isLocked: boolean;
  isSummarizing: boolean;
  runState: string;
  pinned: boolean;
  lastUpdatedAt: number;
  lastSummarizedAt: number | null;
  lastSummaryModel: string | null;
  source: 'ls' | 'transcript';
  turnCount: number;
}

interface LogEntry {
  time: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
}

interface AppState {
  status: { mode: string; lsConnected: boolean; lsAddress?: string; detail: string };
  settings: {
    autoSummarize: boolean;
    autoLockOnManualRename: boolean;
    debounceMs: number;
    maxTitleLength: number;
    includeStatusPrefix: boolean;
    activeProfileId: string;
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
  };
  activeProfileId: string;
  activeModelLabel: string;
  hasLsCsrfToken: boolean;
  hasEnvLsAddress: boolean;
  hasEnvCsrfToken: boolean;
  stopHookActive?: boolean;
  notice?: string;
  batchPending?: {
    count: number;
    skippedLocked: number;
    command: string;
    prompt: string;
  } | null;
  agyDetected: boolean;
  profiles: ProfileView[];
  builtinAntigravityTiers: Array<{ id: string; label: string; detail: string }>;
  stageIcons?: Array<{ key: string; icon: string; defaultIcon: string; label: string; isCustom: boolean }>;
  items: ConversationItemView[];
  logs: LogEntry[];
}

interface DiscoveredCliModel {
  id: string;
  label: string;
  detail?: string;
}

const app = new App({ name: 'Smart Title', version: '0.2.0' }, {});

let state: AppState | null = null;
let activeTab: 'chats' | 'models' | 'settings' | 'logs' = 'chats';
let searchQuery = '';
let lockedOnly = false;
let editingId: string | null = null;
let editingValue = '';
let confirmResummarizeId: string | null = null;
let keyEditProfileId: string | null = null;
let cliModels: DiscoveredCliModel[] | null = null;
let cliDiscoverError: string | null = null;
let discoveringCli = false;
let toastText: string | null = null;
let toastTimer: number | null = null;
let busy = false;
let batchRunning = false;
let batchPending: AppState['batchPending'] = null;
let canSendMessage = false;
let wasSummarizing = false;
let pollTimer: number | null = null;
let newModelProvider: 'antigravity-ls' | 'antigravity-cli' | 'openai-compat' = 'antigravity-ls';

const root = document.getElementById('root')!;

function renderToastOnly(): void {
  const existing = document.getElementById('toast-el');
  if (!toastText) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = toastText;
    return;
  }
  const el = document.createElement('div');
  el.id = 'toast-el';
  el.className = 'toast';
  el.textContent = toastText;
  document.body.appendChild(el);
}

function showToast(msg: string): void {
  toastText = msg;
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastText = null;
    renderToastOnly();
  }, 2400);
  renderToastOnly();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function relTime(ms: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  return `${Math.floor(hr / 24)}天前`;
}

async function callTool<T = AppState>(name: string, args: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.structuredContent) {
      return res.structuredContent as T;
    }
    return null;
  } catch (err) {
    showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function refreshState(callRefresh = false): Promise<void> {
  busy = true;
  render();
  const next = await callTool<AppState>(callRefresh ? 'app_refresh' : 'app_get_state');
  busy = false;
  if (next) {
    state = next;
  }
  render();
}

function filteredItems(): ConversationItemView[] {
  if (!state) return [];
  const q = searchQuery.trim().toLowerCase();
  return state.items.filter((item) => {
    if (lockedOnly && !item.isLocked) return false;
    if (!q) return true;
    const hay = [item.displayTitle, item.customTitle ?? '', item.aiTitle ?? '', item.originalTitle, item.conversationId]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

function renderChatsTab(): string {
  if (!state) return '';
  const items = filteredItems();
  const rows = items.map((item) => {
    const isEditing = editingId === item.conversationId;
    const isConfirming = confirmResummarizeId === item.conversationId;
    const showOrig = item.displayTitle !== item.originalTitle;
    return `
      <div class="card ${item.isLocked ? 'locked' : ''}" data-id="${escapeHtml(item.conversationId)}">
        <div class="card-top">
          <div class="title-wrap">
            ${
              isEditing
                ? `<div class="rename-row">
                     <input class="input" id="rename-input" value="${escapeHtml(editingValue)}" placeholder="留空保存可恢复 AI/原始标题" />
                     <button class="btn primary" data-action="save-rename" data-id="${escapeHtml(item.conversationId)}">保存</button>
                     <button class="btn" data-action="cancel-rename">取消</button>
                   </div>`
                : `<div class="title" data-action="start-rename" data-id="${escapeHtml(item.conversationId)}" title="点击编辑或重命名">${escapeHtml(item.displayTitle)}</div>`
            }
            ${showOrig ? `<div class="subtitle">原始：${escapeHtml(item.originalTitle)}</div>` : ''}
          </div>
          <div class="actions">
            <button class="btn icon" data-action="start-rename" data-id="${escapeHtml(item.conversationId)}" title="重命名">重命名</button>
            <button class="btn icon ${item.isLocked ? 'active' : ''}" data-action="toggle-lock" data-id="${escapeHtml(item.conversationId)}" data-locked="${item.isLocked}" title="${item.isLocked ? '解锁标题' : '锁定标题'}">${item.isLocked ? '已锁定' : '锁定'}</button>
            <button class="btn icon" data-action="resummarize" data-id="${escapeHtml(item.conversationId)}" data-locked="${item.isLocked}" title="立即重新总结">总结</button>
            <button class="btn icon" data-action="restore" data-id="${escapeHtml(item.conversationId)}" title="恢复原始标题">还原</button>
            <button class="btn icon" data-action="copy-title" data-text="${escapeHtml(item.displayTitle)}" title="复制标题">复制</button>
          </div>
        </div>
        <div class="meta-row">
          ${item.pinned ? '<span class="badge info">置顶</span>' : ''}
          ${item.isSummarizing ? '<span class="badge info">总结中...</span>' : ''}
          ${item.runState === 'RUN_STATE_RUNNING' ? '<span class="badge info">运行中</span>' : ''}
          ${item.isLocked ? '<span class="badge lock">已锁定 · 跳过自动总结</span>' : ''}
          ${item.lastSummaryModel ? `<span class="badge">${escapeHtml(item.lastSummaryModel)}</span>` : ''}
          <span>${relTime(item.lastUpdatedAt)}</span>
          <span title="${escapeHtml(item.conversationId)}">#${escapeHtml(item.conversationId.slice(0, 8))}</span>
        </div>
        ${
          isConfirming
            ? `<div class="confirm-bar">
                 <span>该标题已锁定，请选择：</span>
                 <button class="btn primary" data-action="confirm-resummarize-override" data-id="${escapeHtml(item.conversationId)}">临时覆盖并总结</button>
                 <button class="btn" data-action="confirm-resummarize-unlock" data-id="${escapeHtml(item.conversationId)}">解锁并重新总结</button>
                 <button class="btn" data-action="cancel-resummarize">取消</button>
               </div>`
            : ''
        }
      </div>
    `;
  });

  const showHookHint =
    !state.status.lsConnected &&
    state.activeModelLabel.startsWith('antigravity:');

  const unlockedCount = state.items.filter((i) => !i.isLocked).length;

  return `
    ${
      showHookHint
        ? `<div class="badge ok" style="width:100%;justify-content:flex-start;border-radius:8px;padding:7px 10px;margin-bottom:10px;white-space:normal">
             方案 A 已启用：每轮对话收尾自动总结并同步原生侧边栏标题（免 Key · 自动跳过已锁定）。
           </div>`
        : ''
    }
    ${
      batchPending
        ? `<div class="confirm-bar" style="margin-bottom:10px;justify-content:space-between">
             <span>左侧全局面板未获 LS 授权，无法在此直接调用内置模型（已准备 <b>${batchPending.count}</b> 条未锁定任务）。</span>
             <div style="display:flex;gap:6px;flex-wrap:wrap">
               <button class="btn primary" data-action="switch-tab" data-tab="models">前往模型选择</button>
               <button class="btn" data-action="copy-batch-cmd">复制指令</button>
               <button class="btn" data-action="dismiss-batch">关闭</button>
             </div>
           </div>`
        : ''
    }
    <div class="toolbar">
      <input class="input search-input" id="search-input" value="${escapeHtml(searchQuery)}" placeholder="搜索自定义标题、AI 标题、原始首句或 ID..." />
      <button class="btn ${lockedOnly ? 'active' : ''}" data-action="toggle-locked-only">仅看已锁定</button>
      <button class="btn primary" data-action="resummarize-all" ${batchRunning || unlockedCount === 0 ? 'disabled' : ''} title="跳过已锁定对话，总结全部未锁定对话标题">
        ${batchRunning ? '处理中...' : `一键总结全部 (${unlockedCount})`}
      </button>
      <span class="badge">显示 ${items.length} / ${state.items.length}</span>
    </div>
    ${
      items.length > 0
        ? `<div class="list">${rows.join('')}</div>`
        : `<div class="empty">
             <div>暂无匹配的对话记录。</div>
             <div style="margin-top:8px;font-size:12px">${escapeHtml(state.status.detail)}</div>
           </div>`
    }
  `;
}

function renderModelsTab(): string {
  if (!state) return '';
  const profileRows = state.profiles
    .map((p) => {
      const isActive = p.id === state!.activeProfileId;
      const isEditingKey = keyEditProfileId === p.id;
      const keyBadge =
        p.provider === 'openai-compat'
          ? p.hasApiKey
            ? '<span class="badge ok">已配置 API Key</span>'
            : p.isLocal
              ? '<span class="badge info">本地免 Key</span>'
              : '<span class="badge warn">未配置 API Key</span>'
          : '<span class="badge ok">Antigravity 免 Key</span>';
      return `
        <div class="profile-item ${isActive ? 'active' : ''}">
          <div style="min-width:0;flex:1">
            <div style="font-weight:600">${isActive ? '✓ ' : ''}${escapeHtml(p.label)}</div>
            <div class="meta-row" style="margin-top:4px">
              <span class="badge">${escapeHtml(p.badge)}</span>
              ${keyBadge}
              ${p.baseUrl ? `<span>${escapeHtml(p.baseUrl)}</span>` : ''}
            </div>
            ${
              isEditingKey
                ? `<div class="rename-row" style="margin-top:8px">
                     <input class="input" type="password" id="api-key-input" placeholder="输入 API Key（留空保存将清除）" />
                     <button class="btn primary" data-action="save-api-key" data-id="${escapeHtml(p.id)}">保存 Key</button>
                     <button class="btn" data-action="cancel-api-key">取消</button>
                   </div>`
                : ''
            }
          </div>
          <div class="actions">
            ${isActive ? '<span class="badge info">当前使用</span>' : `<button class="btn primary" data-action="activate-profile" data-id="${escapeHtml(p.id)}">启用</button>`}
            ${p.provider === 'openai-compat' ? `<button class="btn" data-action="edit-api-key" data-id="${escapeHtml(p.id)}">配置 Key</button>` : ''}
            ${state!.profiles.length > 1 ? `<button class="btn danger" data-action="delete-profile" data-id="${escapeHtml(p.id)}">删除</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  const tierRows = state.builtinAntigravityTiers
    .map(
      (t) => `
        <div class="profile-item">
          <div>
            <div style="font-weight:600">${escapeHtml(t.label)}</div>
            <div class="subtitle">${escapeHtml(t.detail)} · <code>antigravity:${escapeHtml(t.id)}</code></div>
          </div>
          <button class="btn primary" data-action="import-ls-tier" data-model="${escapeHtml(t.id)}" data-label="${escapeHtml(t.label)}">直接选用</button>
        </div>
      `,
    )
    .join('');

  const cliListHtml =
    cliModels === null
      ? ''
      : cliModels.length > 0
        ? cliModels
            .map(
              (m) => `
                <div class="profile-item">
                  <div>
                    <div style="font-weight:600">${escapeHtml(m.label)}</div>
                    <div class="subtitle">agy:${escapeHtml(m.id)} ${m.detail ? '· ' + escapeHtml(m.detail) : ''}</div>
                  </div>
                  <button class="btn primary" data-action="import-cli-model" data-model="${escapeHtml(m.id)}" data-label="${escapeHtml(m.label)}">导入并启用</button>
                </div>
              `,
            )
            .join('')
        : `<div class="subtitle">${escapeHtml(cliDiscoverError || '未在 agy models 中检测到可用模型。')}</div>`;

  return `
    <div class="section">
      <h2>已配置模型预设</h2>
      ${profileRows}
    </div>
    <div class="section">
      <h2>直接选用 Antigravity 模型（免 API Key）</h2>
      ${tierRows}
      <div style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <button class="btn" data-action="discover-agy-models" ${discoveringCli ? 'disabled' : ''}>
          ${discoveringCli ? '探测中...' : '探测 agy CLI 实时模型列表'}
        </button>
        <span class="subtitle">${state.agyDetected ? '已检测到 agy CLI' : '未检测到 agy CLI，可直接使用上方内置档位'}</span>
      </div>
      <div style="margin-top:8px">${cliListHtml}</div>
    </div>
    <div class="section">
      <h2>添加自定义模型</h2>
      <div class="grid">
        <div class="field">
          <label>来源类型</label>
          <select class="select" id="new-model-provider">
            <option value="antigravity-ls" ${newModelProvider === 'antigravity-ls' ? 'selected' : ''}>Antigravity 会话服务（免 Key）</option>
            <option value="antigravity-cli" ${newModelProvider === 'antigravity-cli' ? 'selected' : ''}>Antigravity CLI · agy（免 Key）</option>
            <option value="openai-compat" ${newModelProvider === 'openai-compat' ? 'selected' : ''}>OpenAI 兼容 API（Key / Ollama）</option>
          </select>
        </div>
        <div class="field">
          <label>显示名称</label>
          <input class="input" id="new-model-label" placeholder="例如：Antigravity Pro / 公司网关" />
        </div>
        <div class="field">
          <label>模型 ID</label>
          <input class="input" id="new-model-id" placeholder="例如：flash_lite / gpt-4o-mini" />
        </div>
        ${
          newModelProvider === 'openai-compat'
            ? `<div class="field">
                 <label>Base URL</label>
                 <input class="input" id="new-model-url" placeholder="https://api.openai.com/v1" />
               </div>
               <div class="field">
                 <label>API Key（可选，本地 Ollama 留空）</label>
                 <input class="input" type="password" id="new-model-key" placeholder="sk-..." />
               </div>`
            : ''
        }
      </div>
      <div style="margin-top:10px">
        <button class="btn primary" data-action="add-custom-model">添加并启用</button>
      </div>
    </div>
  `;
}

function renderSettingsTab(): string {
  if (!state) return '';
  const s = state.settings;
  return `
    <div class="section">
      <h2>自动化与标题规则</h2>
      <div class="toggle-row">
        <span>启用每轮对话后自动总结</span>
        <input type="checkbox" id="set-auto-summarize" data-setting-key="autoSummarize" data-setting-type="bool" ${s.autoSummarize ? 'checked' : ''} />
      </div>
      <div class="toggle-row">
        <span>手动重命名后自动锁定标题</span>
        <input type="checkbox" id="set-auto-lock" data-setting-key="autoLockOnManualRename" data-setting-type="bool" ${s.autoLockOnManualRename ? 'checked' : ''} />
      </div>
      <div class="toggle-row">
        <span>启用图标前缀</span>
        <input type="checkbox" id="set-status-prefix" data-setting-key="includeStatusPrefix" data-setting-type="bool" ${s.includeStatusPrefix ? 'checked' : ''} />
      </div>
      <div class="toggle-row">
        <span>同步更新 Antigravity 原生侧边栏标题</span>
        <input type="checkbox" id="set-sync-native" data-setting-key="syncToNativeTitle" data-setting-type="bool" ${s.syncToNativeTitle ? 'checked' : ''} />
      </div>
      <div class="setting-list" style="margin-top:8px">
        <div class="setting-row">
          <label for="set-debounce">防抖静默时间 (ms)</label>
          <input class="input" type="number" id="set-debounce" data-setting-key="debounceMs" data-setting-type="number" value="${s.debounceMs}" />
        </div>
        <div class="setting-row">
          <label for="set-max-len">最大标题长度（不含图标）</label>
          <input class="input" type="number" id="set-max-len" data-setting-key="maxTitleLength" data-setting-type="number" value="${s.maxTitleLength}" />
        </div>
        <div class="setting-row">
          <label for="set-turns">上下文最近轮数</label>
          <input class="input" type="number" id="set-turns" data-setting-key="contextWindowTurns" data-setting-type="number" value="${s.contextWindowTurns}" />
        </div>
        <div class="setting-row">
          <label for="set-poll">轮询间隔 (ms)</label>
          <input class="input" type="number" id="set-poll" data-setting-key="pollIntervalMs" data-setting-type="number" value="${s.pollIntervalMs}" />
        </div>
        <div class="setting-row">
          <label for="set-temp">温度 (temperature)</label>
          <input class="input" type="number" step="0.1" id="set-temp" data-setting-key="temperature" data-setting-type="number" value="${s.temperature}" />
        </div>
        <div class="setting-row">
          <label for="set-max-tokens">最大 Token (max_tokens)</label>
          <input class="input" type="number" id="set-max-tokens" data-setting-key="maxTokens" data-setting-type="number" value="${s.maxTokens}" />
        </div>
      </div>
      <div class="field" style="margin-top:10px">
        <label for="set-prompt">总结 System Prompt</label>
        <textarea class="textarea" id="set-prompt" data-setting-key="summaryPrompt" data-setting-type="string" rows="3">${escapeHtml(s.summaryPrompt)}</textarea>
      </div>
    </div>
    ${
      state.stageIcons && state.stageIcons.length > 0
        ? `<div class="section">
             <h2>自定义图标映射</h2>
             <div class="subtitle" style="margin-bottom:10px">每行对应一个对话阶段；修改图标后点击「保存」或按回车生效，点击「恢复」还原默认图标。</div>
             <div class="list">
               ${state.stageIcons
                 .map(
                   (item) => `
                     <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border:1px solid var(--color-border-primary,#e2e6ec);border-radius:8px;background:var(--color-background-primary,#fff)">
                       <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
                         <span style="font-size:16px;line-height:1;width:22px;text-align:center">${escapeHtml(item.icon)}</span>
                         <span style="font-weight:600">${escapeHtml(item.label)}</span>
                         <span class="badge">${escapeHtml(item.key)}</span>
                         ${item.isCustom ? `<span class="badge info">默认 ${escapeHtml(item.defaultIcon)}</span>` : ''}
                       </div>
                       <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                         <input class="input" data-stage-input="${escapeHtml(item.key)}" value="${escapeHtml(item.icon)}" style="width:56px;text-align:center;padding:4px 6px" title="输入自定义图标（默认：${escapeHtml(item.defaultIcon)}）" />
                         <button class="btn icon primary" data-action="save-stage-icon" data-stage="${escapeHtml(item.key)}">保存</button>
                         <button class="btn icon" data-action="reset-stage-icon" data-stage="${escapeHtml(item.key)}" ${item.isCustom ? '' : 'disabled'} title="恢复默认图标 ${escapeHtml(item.defaultIcon)}">恢复</button>
                       </div>
                     </div>`,
                 )
                 .join('')}
             </div>
           </div>`
        : ''
    }
    <div class="section">
      <h2>Antigravity 连接与路径（可选覆盖）</h2>
      <div class="subtitle" style="margin-bottom:8px">
        环境状态：LS_ADDRESS=${state.hasEnvLsAddress ? '已注入' : '未注入'} · CSRF_TOKEN=${state.hasEnvCsrfToken ? '已注入' : '未注入'} · 已保存Token=${state.hasLsCsrfToken ? '是' : '否'}
      </div>
      <div class="setting-list">
        <div class="setting-row">
          <label for="set-ls-addr">LS Address（留空自动读取环境变量）</label>
          <input class="input" id="set-ls-addr" data-setting-key="lsAddress" data-setting-type="string" value="${escapeHtml(s.lsAddress)}" placeholder="localhost:2698" />
        </div>
        <div class="setting-row">
          <label for="set-ls-token">LS CSRF Token（留空保持不变）</label>
          <input class="input" type="password" id="set-ls-token" data-setting-key="lsCsrfToken" data-setting-type="secret" placeholder="仅在环境变量缺失时填写" />
        </div>
        <div class="setting-row">
          <label for="set-brain-dir">Brain 目录（留空使用默认）</label>
          <input class="input" id="set-brain-dir" data-setting-key="brainDir" data-setting-type="string" value="${escapeHtml(s.brainDir)}" placeholder="~/.gemini/antigravity/brain" />
        </div>
        <div class="setting-row">
          <label for="set-agy-path">agy CLI 路径（可选）</label>
          <input class="input" id="set-agy-path" data-setting-key="agyCliPath" data-setting-type="string" value="${escapeHtml(s.agyCliPath)}" placeholder="自动探测" />
        </div>
      </div>
      <div class="subtitle" style="margin-top:8px">所有修改会自动保存并立即生效。</div>
    </div>
  `;
}

function renderLogsTab(): string {
  if (!state) return '';
  if (state.logs.length === 0) {
    return '<div class="empty">暂无日志输出。</div>';
  }
  return `
    <div class="section" style="padding:4px 8px">
      ${state.logs
        .map(
          (l) =>
            `<div class="log-line log-${l.level}">[${escapeHtml(l.time.slice(11, 19))}] [${l.level}] ${escapeHtml(l.message)}</div>`,
        )
        .join('')}
    </div>
  `;
}

function render(): void {
  if (!state) {
    root.innerHTML = `<div style="padding:24px;text-align:center;color:var(--color-text-secondary,#666)">正在加载 Smart Title...</div>`;
    return;
  }

  const statusClass = state.status.lsConnected ? 'ok' : state.status.mode === 'transcript-only' ? 'warn' : '';
  const statusLabel = state.status.lsConnected ? 'LS 已连接' : state.status.mode === 'transcript-only' ? '离线读取' : '未连接';

  root.innerHTML = `
    <header>
      <div class="container header-inner">
        <div class="brand">
          <h1>Smart Title</h1>
          <span class="badge ${statusClass}" title="${escapeHtml(state.status.detail)}">${statusLabel}</span>
          <button class="btn icon" data-action="switch-tab" data-tab="models" title="点击切换总结模型">${escapeHtml(state.activeModelLabel)}</button>
        </div>
        <div class="header-actions">
          <button class="btn ${state.settings.autoSummarize ? 'active' : ''}" data-action="toggle-auto">
            ${state.settings.autoSummarize ? '自动总结：开' : '自动总结：关'}
          </button>
          <button class="btn refresh-btn" data-action="refresh" ${busy ? 'disabled' : ''}>${busy ? '刷新中...' : '刷新'}</button>
        </div>
      </div>
    </header>
    <div class="tabs">
      <div class="container tabs-inner">
        <button class="tab ${activeTab === 'chats' ? 'active' : ''}" data-action="switch-tab" data-tab="chats">对话列表 (${state.items.length})</button>
        <button class="tab ${activeTab === 'models' ? 'active' : ''}" data-action="switch-tab" data-tab="models">模型选择</button>
        <button class="tab ${activeTab === 'settings' ? 'active' : ''}" data-action="switch-tab" data-tab="settings">设置</button>
        <button class="tab ${activeTab === 'logs' ? 'active' : ''}" data-action="switch-tab" data-tab="logs">日志</button>
      </div>
    </div>
    <main>
      <div class="container${activeTab === 'logs' ? ' wide' : ''}">
      ${
        activeTab === 'chats'
          ? renderChatsTab()
          : activeTab === 'models'
            ? renderModelsTab()
            : activeTab === 'settings'
              ? renderSettingsTab()
              : renderLogsTab()
      }
      </div>
    </main>
  `;
  renderToastOnly();

  if (editingId) {
    const input = document.getElementById('rename-input') as HTMLInputElement | null;
    if (input) {
      input.focus();
      input.select();
    }
  }
}

root.addEventListener('input', (ev) => {
  const target = ev.target as HTMLElement;
  if (target.id === 'search-input') {
    searchQuery = (target as HTMLInputElement).value;
    const cursor = (target as HTMLInputElement).selectionStart;
    render();
    const next = document.getElementById('search-input') as HTMLInputElement | null;
    if (next) {
      next.focus();
      if (cursor !== null) next.setSelectionRange(cursor, cursor);
    }
  } else if (target.id === 'rename-input') {
    editingValue = (target as HTMLInputElement).value;
  }
});

root.addEventListener('change', async (ev) => {
  const target = ev.target as HTMLElement;
  if (target.id === 'new-model-provider') {
    newModelProvider = (target as HTMLSelectElement).value as typeof newModelProvider;
    render();
    return;
  }
  const settingKey = target.dataset.settingKey;
  if (settingKey) {
    const settingType = target.dataset.settingType;
    const patch: Record<string, unknown> = {};
    if (settingType === 'bool') {
      patch[settingKey] = (target as HTMLInputElement).checked;
    } else if (settingType === 'number') {
      const val = Number((target as HTMLInputElement).value);
      if (!Number.isFinite(val)) {
        return;
      }
      patch[settingKey] = val;
    } else if (settingType === 'secret') {
      const secret = (target as HTMLInputElement).value.trim();
      if (!secret) {
        return;
      }
      patch[settingKey] = secret;
    } else {
      patch[settingKey] = (target as HTMLInputElement | HTMLTextAreaElement).value;
    }
    const next = await callTool<AppState>('app_update_settings', patch);
    if (next) {
      state = next;
      if (settingType === 'secret') {
        (target as HTMLInputElement).value = '';
      }
      if (settingKey === 'autoSummarize') {
        render();
      }
      showToast('已自动保存');
    }
  }
});

root.addEventListener('keydown', async (ev) => {
  const target = ev.target as HTMLElement;
  if (target.id === 'rename-input') {
    if (ev.key === 'Enter' && editingId) {
      const id = editingId;
      const val = editingValue;
      editingId = null;
      const next = await callTool<AppState>('app_rename', { conversationId: id, title: val });
      if (next) state = next;
      showToast(val.trim() ? '已更新并保存标题' : '已清除自定义标题');
    } else if (ev.key === 'Escape') {
      editingId = null;
      render();
    }
  } else if (target.dataset.stageInput && ev.key === 'Enter') {
    const stage = target.dataset.stageInput;
    const icon = (target as HTMLInputElement).value.trim();
    const next = await callTool<AppState>('app_set_stage_icon', { stage, icon });
    if (next) state = next;
    showToast(icon ? '已保存自定义图标' : '已恢复默认图标');
  }
});

root.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest('[data-action]') as HTMLElement | null;
  if (!btn || !state) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id ?? '';

  if (action === 'switch-tab') {
    const nextTab = (btn.dataset.tab as typeof activeTab) || 'chats';
    activeTab = nextTab;
    render();
    if (nextTab === 'logs') {
      // Silently fetch latest logs without toggling `busy` (prevents header button flicker).
      void callTool<AppState>('app_get_state').then((next) => {
        if (next && activeTab === 'logs') {
          state = next;
          const mainContainer = root.querySelector('main .container');
          if (mainContainer) {
            mainContainer.innerHTML = renderLogsTab();
          }
        }
      });
    }
    return;
  }
  if (action === 'refresh') {
    await refreshState(true);
    return;
  }
  if (action === 'toggle-auto') {
    const next = await callTool<AppState>('app_update_settings', {
      autoSummarize: !state.settings.autoSummarize,
    });
    if (next) state = next;
    showToast(state.settings.autoSummarize ? '已开启自动总结' : '已暂停自动总结');
    return;
  }
  if (action === 'toggle-locked-only') {
    lockedOnly = !lockedOnly;
    render();
    return;
  }
  if (action === 'start-rename') {
    const item = state.items.find((x) => x.conversationId === id);
    if (!item) return;
    editingId = id;
    editingValue = item.displayTitle;
    render();
    return;
  }
  if (action === 'cancel-rename') {
    editingId = null;
    render();
    return;
  }
  if (action === 'save-rename') {
    const val = (document.getElementById('rename-input') as HTMLInputElement | null)?.value ?? editingValue;
    editingId = null;
    const next = await callTool<AppState>('app_rename', { conversationId: id, title: val });
    if (next) state = next;
    showToast(val.trim() ? '已保存自定义标题' : '已清除自定义标题');
    return;
  }
  if (action === 'toggle-lock') {
    const locked = btn.dataset.locked === 'true';
    const next = await callTool<AppState>('app_set_locked', { conversationId: id, locked: !locked });
    if (next) state = next;
    showToast(!locked ? '已锁定标题（跳过自动总结）' : '已解锁标题');
    return;
  }
  if (action === 'resummarize-all') {
    batchRunning = true;
    render();
    const next = await callTool<AppState>('app_resummarize_all');
    batchRunning = false;
    if (next) {
      state = next;
      const pending = next.batchPending ?? null;
      if (pending && canSendMessage) {
        try {
          await app.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: pending.prompt }],
          });
          batchPending = null;
          showToast(`已自动开始批量总结（${pending.count} 条未锁定对话）`);
          scheduleFastPoll();
          render();
          return;
        } catch {
          // Fall through to inline banner if host declined sendMessage.
        }
      }
      batchPending = pending;
      if (!pending) {
        scheduleFastPoll();
      }
    }
    showToast(next?.notice ?? '已自动开始批量总结');
    return;
  }
  if (action === 'save-stage-icon') {
    const stage = btn.dataset.stage ?? '';
    const input = document.querySelector(`[data-stage-input="${stage}"]`) as HTMLInputElement | null;
    const icon = input?.value.trim() ?? '';
    const next = await callTool<AppState>('app_set_stage_icon', { stage, icon });
    if (next) state = next;
    showToast(icon ? `已更新图标：${icon}` : '已恢复默认图标');
    return;
  }
  if (action === 'reset-stage-icon') {
    const stage = btn.dataset.stage ?? '';
    const next = await callTool<AppState>('app_set_stage_icon', { stage, icon: '' });
    if (next) state = next;
    showToast('已恢复默认图标');
    return;
  }
  if (action === 'copy-batch-cmd' && batchPending) {
    try {
      await navigator.clipboard.writeText(batchPending.command);
      showToast('已复制命令，粘贴到任意 Antigravity 对话执行即可');
    } catch {
      showToast('复制失败，请手动复制');
    }
    return;
  }
  if (action === 'dismiss-batch') {
    batchPending = null;
    render();
    return;
  }
  if (action === 'resummarize') {
    const locked = btn.dataset.locked === 'true';
    if (locked) {
      confirmResummarizeId = id;
      render();
      return;
    }
    const next = await callTool<AppState>('app_resummarize', { conversationId: id });
    if (next) state = next;
    showToast(next?.notice ?? '已加入重新总结队列');
    return;
  }
  if (action === 'cancel-resummarize') {
    confirmResummarizeId = null;
    render();
    return;
  }
  if (action === 'confirm-resummarize-override') {
    confirmResummarizeId = null;
    const next = await callTool<AppState>('app_resummarize', { conversationId: id, allowWhileLocked: true });
    if (next) state = next;
    showToast('已提交临时覆盖总结');
    return;
  }
  if (action === 'confirm-resummarize-unlock') {
    confirmResummarizeId = null;
    const next = await callTool<AppState>('app_resummarize', { conversationId: id, unlockFirst: true });
    if (next) state = next;
    showToast('已解锁并提交总结');
    return;
  }
  if (action === 'restore') {
    const next = await callTool<AppState>('app_restore_original', { conversationId: id });
    if (next) state = next;
    showToast('已恢复为原始标题');
    return;
  }
  if (action === 'copy-title') {
    const text = btn.dataset.text ?? '';
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制：${text}`);
    } catch {
      showToast('复制失败，请手动选中文本');
    }
    return;
  }
  if (action === 'activate-profile') {
    const next = await callTool<AppState>('app_set_active_profile', { profileId: id });
    if (next) state = next;
    showToast(`已切换模型：${state.activeModelLabel}`);
    return;
  }
  if (action === 'delete-profile') {
    const next = await callTool<AppState>('app_delete_profile', { profileId: id });
    if (next) state = next;
    showToast('已删除模型预设');
    return;
  }
  if (action === 'edit-api-key') {
    keyEditProfileId = id;
    render();
    return;
  }
  if (action === 'cancel-api-key') {
    keyEditProfileId = null;
    render();
    return;
  }
  if (action === 'save-api-key') {
    const key = (document.getElementById('api-key-input') as HTMLInputElement | null)?.value ?? '';
    keyEditProfileId = null;
    const next = await callTool<AppState>('app_set_api_key', { profileId: id, apiKey: key });
    if (next) state = next;
    showToast(key.trim() ? '已保存 API Key' : '已清除 API Key');
    return;
  }
  if (action === 'discover-agy-models') {
    discoveringCli = true;
    render();
    const res = await callTool<{ cliModels: DiscoveredCliModel[]; error?: string }>('app_discover_agy_models');
    discoveringCli = false;
    cliModels = res?.cliModels ?? [];
    cliDiscoverError = res?.error ?? null;
    render();
    return;
  }
  if (action === 'import-ls-tier') {
    const model = btn.dataset.model ?? 'flash_lite';
    const label = btn.dataset.label ?? `Antigravity ${model}`;
    const next = await callTool<AppState>('app_save_profile', {
      id: `agyls-${model}`,
      label,
      provider: 'antigravity-ls',
      model,
    });
    if (next) state = next;
    showToast(`已启用：${label}`);
    return;
  }
  if (action === 'import-cli-model') {
    const model = btn.dataset.model ?? '';
    const label = btn.dataset.label ?? model;
    const next = await callTool<AppState>('app_save_profile', {
      id: `agy-${model}`,
      label: `Antigravity · ${label}`,
      provider: 'antigravity-cli',
      model,
    });
    if (next) state = next;
    showToast(`已导入并启用：${label}`);
    return;
  }
  if (action === 'add-custom-model') {
    const label = (document.getElementById('new-model-label') as HTMLInputElement | null)?.value.trim() ?? '';
    const model = (document.getElementById('new-model-id') as HTMLInputElement | null)?.value.trim() ?? '';
    const baseUrl = (document.getElementById('new-model-url') as HTMLInputElement | null)?.value.trim() ?? '';
    const apiKey = (document.getElementById('new-model-key') as HTMLInputElement | null)?.value ?? '';
    if (!label || !model) {
      showToast('请填写显示名称和模型 ID');
      return;
    }
    const next = await callTool<AppState>('app_save_profile', {
      label,
      provider: newModelProvider,
      baseUrl: newModelProvider === 'openai-compat' ? baseUrl : undefined,
      model,
      apiKey: newModelProvider === 'openai-compat' ? apiKey : undefined,
    });
    if (next) state = next;
    showToast(`已添加并启用：${label}`);
  }
});

// Register MCP Apps lifecycle handlers BEFORE connect()
app.ontoolresult = (result) => {
  if (result.structuredContent) {
    state = result.structuredContent as AppState;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

function scheduleFastPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
  }
  const tick = async () => {
    const activeEl = document.activeElement as HTMLElement | null;
    const isEditingField =
      activeEl &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');
    if (!editingId && !confirmResummarizeId && !keyEditProfileId && !isEditingField && activeTab !== 'settings') {
      const next = await callTool<AppState>('app_get_state');
      if (next) {
        const nowSummarizing = next.items.some((item) => item.isSummarizing);
        state = next;
        if (activeTab === 'logs') {
          const mainContainer = root.querySelector('main .container');
          if (mainContainer) {
            mainContainer.innerHTML = renderLogsTab();
          }
        } else {
          render();
        }
        if (wasSummarizing && !nowSummarizing) {
          showToast('批量总结已完成');
        }
        wasSummarizing = nowSummarizing;
        pollTimer = window.setTimeout(() => void tick(), nowSummarizing ? 1500 : 6000);
        return;
      }
    }
    pollTimer = window.setTimeout(() => void tick(), 6000);
  };
  pollTimer = window.setTimeout(() => void tick(), 1500);
}

async function init(): Promise<void> {
  await app.connect();
  const caps = app.getHostCapabilities();
  canSendMessage = Boolean(caps?.message);
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (!state) {
    await refreshState(false);
  }
  scheduleFastPoll();
}

void init();
