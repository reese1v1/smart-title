# Smart Title (Antigravity App Plugin)

为 **Antigravity App** 提供侧边栏对话智能标题管理：

- **方案 A · 自动同步原生侧边栏（默认，免 Key）**：通过插件规则 `rules/AGENTS.md` 在每轮对话收尾时调用 `server/sync-title.cjs --stage <stage> --title "<主题 · 最新状态>"`，自动校验锁定状态与 `autoSummarize` 开关，并直接更新 Antigravity App 原生侧边栏 `annotations.title`。
- **固化阶段图标映射（禁止模型随意生成 Emoji）**：
  - `💡` 构思 (`brainstorm`) · `📐` 设计 (`design`) · `💻` 编码 (`coding`) · `🐛` 排查 (`debugging`) · `🧪` 验证 (`verifying`)
  - `✅` 完成 (`done`) · `⏳` 待确认 (`pending`) · `📝` 文档 (`docs`) · `⚙️` 配置 (`ops`) · `💬` 日常对话 (`chat`)
- **一键总结全部未锁定对话**：点击 **Smart Title** 面板的 **「一键总结全部」** 按钮，自动跳过所有已锁定对话（零额外 Token 消耗）。
- **多模型支持**：支持 Antigravity 内置档位（`flash_lite` / `flash` / `pro`）、`agy models` 动态列表、以及自定义 OpenAI 兼容 API（含本地 Ollama）。
- **双入口交互 UI**：安装后出现在 **Antigravity App 左侧边栏**（`global`）与 **右侧辅助栏 `+` 菜单**（`aux_pane`）中的 **Smart Title**。
