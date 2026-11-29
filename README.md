# Gemini Task Auto

一个基于 **Chrome Manifest V3** 的浏览器扩展，内置完整本地 Dashboard，专门针对 `gemini.google.com` 的真实 DOM 结构，自动发现侧边栏带有待审批标记（`flag`）的任务会话、切换进入会话，并通过 **AI 安全审查**（支持 **OpenCode Go** 订阅与 **OpenAI 兼容 Chat Completions API**）决定自动点击 **允许 / Allow**、发送纠偏提示词（Steer）或留给人工处理。

## 精确匹配的 Gemini 真实 DOM 结构

- **侧边栏会话列表**：`gem-nav-list-item[data-test-id="conversation"]`（读取 `data-conversation-id`、`.title-text` 和 `a[href*="/app/"]`）
- **待审批任务标记**：会话内的 `mat-icon[fonticon="flag"], mat-icon[data-mat-icon-name="flag"]`（位于 `<remy-goal-status-badge>` 内）
- **允许按钮**：`gem-button.primary-button button`（匹配文本 `允许` / `Allow` 等可配置标签，同时识别同容器内的取消/拒绝按钮）

## 核心功能

1. **自动发现并切换 Flag 会话**：开启后定期扫描左侧会话列表，发现带 `flag` 图标的非当前会话时自动点击切换。
2. **双模式审批**：
   - **`review` 模式（默认）**：由扩展后台 Service Worker 调用 LLM API 审查确认卡片与最近上下文，返回结构化 JSON 决策：
     - `approve`（且风险不超过 `maxAutoApproveRisk`）：自动点击 **允许 / Allow**；
     - `steer`：先点击取消/拒绝（可配置），再自动向 Gemini 输入框发送纠偏指令；
     - `reject`（或 API 异常时的默认 fail-safe）：不点击，留给人工处理并记录审计日志。
   - **`direct` 模式**：不调用 API，延迟后直接点击 **允许 / Allow**。
3. **两种 LLM API 配置方式**：
   - **OpenCode Go 订阅**：默认端点 `https://opencode.ai/zen/go/v1/chat/completions`，自动附带 `x-opencode-session` 请求头并自动去除 `opencode-go/` 模型前缀（如 `kimi-k2.7-code`、`deepseek-v4-pro`）。
   - **OpenAI 兼容 Chat Completions API**：自定义 `API Key`、`Base URL`（默认 `https://api.openai.com/v1`）和 `Model`。
4. **工具栏 Popup + 完整 Dashboard**：点击扩展图标可快速开关与切换模式，点击 **Open Dashboard** 打开完整面板，实时查看会话列表、Flag 状态、手动审批/纠偏、API 测试和审计日志。

## 安装与使用

1. 拉取仓库：
   ```bash
   git clone https://github.com/itheamyvalgulious/Gemini-Task-Auto.git
   ```
2. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，直接选择 `Gemini-Task-Auto` 根目录。
4. 点击工具栏扩展图标 → **Open Dashboard** → 在 **API & Safety Settings** 中填入你的 OpenCode Go 或 OpenAI 兼容 API Key 并点击 **Test LLM API** 验证。
5. 保持一个已登录的 `https://gemini.google.com/app` 标签页打开，启用开关即可运行。

## License

[MIT](LICENSE)
