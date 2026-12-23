# Smart Title

为 **Antigravity App** 与 **Antigravity IDE / VS Code** 设计的对话智能标题管理工具，解决侧边栏长期沿用首句导致难以检索的问题。

## 核心特性

- **实时状态总结**：在多轮对话推进中按最新主题与阶段更新标题（支持防抖、内容哈希判重、队列任务合并与并发竞态丢弃）。
- **固定 + 可自定义阶段图标映射**：内置 10 类任务阶段图标（构思 `💡`、设计 `📐`、编码 `💻`、排查 `🐛`、验证 `🧪`、完成 `✅`、待确认 `⏳`、文档 `📝`、配置 `⚙️`、日常对话 `💬`），自动剥离模型随意生成的野 Emoji，并支持逐项自定义图标与一键恢复默认。
- **手动重命名与标题锁定**：重命名后默认自动锁定；锁定状态下完全跳过自动总结，零额外 Token 消耗。
- **多模型自由切换（含免 API Key）**：
  - `antigravity-cli`（`agy -p` + 动态 `agy models` 列表，免 API Key）
  - `antigravity-ls`（`ConversationService`，免 API Key）
  - `openai-compat`（Gemini / OpenAI / DeepSeek / 本地 Ollama / 自定义网关）
  - `host-lm`（动态探测宿主 `vscode.lm`）
- **一键总结全部未锁定对话**：跳过所有已锁定对话，当 MCP 进程无 LS 凭证但本机已安装 `agy` CLI 时自动回退至 `agy CLI (gemini-4-hydrogen-low)` 直接执行。
- **双宿主支持**：
  - **Antigravity App 插件（MCP App）**：位于 `app-plugin/`，提供 `global` 左侧全局视图与 `aux_pane` 右侧辅助栏入口，深浅主题自适应、设置即时保存、日志全宽查看。
  - **Antigravity IDE / VS Code 扩展（`.vsix`）**：位于根目录 `src/`，提供独立 `TreeView` 侧边栏与 `SecretStorage` 密钥加密存储。

## 仓库结构

```text
.
├── src/                  # 共享核心逻辑与 VS Code / Antigravity IDE 扩展源码
├── test/                 # 核心调度、锁状态机、竞态防护、图标映射单元测试
├── resources/            # VS Code 扩展图标
├── app-plugin/           # Antigravity App 原生插件（MCP App + Stop Hook + Rule + CLI）
│   ├── src/              # server.ts / ui.ts / app.html / onStopHook.ts / syncTitleCli.ts
│   ├── scripts/          # 单文件 HTML 打包脚本
│   └── plugin-files/     # plugin.json / mcp_config.json / hooks.json / rules/AGENTS.md / assets/
├── package.json          # VS Code 扩展清单
├── tsconfig.json
└── LICENSE
```

## 快速开始

### 1. 构建并安装 Antigravity App 插件

```bash
cd app-plugin
npm install
npm run build
```

将构建产物与 `plugin-files/` 复制到插件目录（Windows：`%USERPROFILE%\.gemini\config\plugins\smart-chat-title\`，macOS/Linux：`~/.gemini/config/plugins/smart-chat-title/`）：

```bash
# 结构示例：
# smart-chat-title/
#   plugin.json, mcp_config.json, hooks.json, README.md
#   assets/logo.svg
#   rules/AGENTS.md
#   server/{index.cjs, on-stop.cjs, sync-title.cjs, app.html}
```

校验插件格式（需安装 `agy` CLI）：

```bash
agy plugin validate --strict ~/.gemini/config/plugins/smart-chat-title
```

### 2. 运行单元测试与打包 VS Code `.vsix` 扩展

```bash
npm install
npm run compile
npm run compile:test
npm test
npm run package
```

## License

MIT
