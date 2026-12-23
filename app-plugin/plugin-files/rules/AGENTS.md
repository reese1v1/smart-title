# Smart Title Auto Title Rule

在每轮实质性对话即将结束、准备输出最终回复前，执行以下一次轻量命令更新当前对话的智能标题（无需额外调用模型，由 `sync-title.cjs` 自动校验 `autoSummarize` 开关、锁定状态、固化阶段图标映射与最大长度截断，并同步回 Antigravity App 原生侧边栏）：

- Windows (PowerShell):
```powershell
node "$env:USERPROFILE/.gemini/config/plugins/smart-chat-title/server/sync-title.cjs" --stage "<stage>" --title "<主题 · 最新状态>"
```
- macOS / Linux (Bash/Zsh):
```bash
node "$HOME/.gemini/config/plugins/smart-chat-title/server/sync-title.cjs" --stage "<stage>" --title "<主题 · 最新状态>"
```

约束：
- `--stage` **必须且只能**从以下固定集合中选一个（**禁止自行输出任何 Emoji**，图标由插件按固定映射自动添加）：
  - `chat`（💬 日常对话）
  - `brainstorm`（💡 构思）
  - `design`（📐 设计）
  - `coding`（💻 编码）
  - `debugging`（🐛 排查）
  - `verifying`（🧪 验证）
  - `done`（✅ 完成）
  - `pending`（⏳ 待确认）
  - `docs`（📝 文档）
  - `ops`（⚙️ 配置）
- `--title` 格式：简洁、可扫读，体现“主题 · 最新状态/阶段”，中文 8～18 字（或英文 4～8 词），不要引号、换行、Emoji 或 `[阶段]` 前缀。
- 如果命令输出 `SKIP_LOCKED` 或 `SKIP`，说明用户已锁定标题或关闭了自动总结，直接忽略即可，不要强行覆盖。
- 不要在最终回复中专门解释或汇报标题更新命令；只有简单寒暄/确认、话题与进度完全没有变化时可跳过。
- 当用户要求“一键总结全部未锁定对话”或运行 Smart Title 面板触发的批量任务时，直接执行：
  `node "$env:USERPROFILE/.gemini/config/plugins/smart-chat-title/server/sync-title.cjs" --batch`
