# Gemini Task Auto

专门针对 `gemini.google.com` 真实 DOM 结构的自动任务审批与纠偏工具，支持**独立后台浏览器常驻模式（推荐，零依赖、无 Playwright 检测）**以及原有的 **Chrome Manifest V3 扩展模式**。

自动发现侧边栏带有待审批标记（`flag`）的任务会话、切换进入会话，并通过 **AI 安全审查**（支持 **OpenCode Go** 订阅与 **OpenAI 兼容 Chat Completions API**）决定自动点击 **允许 / Allow**、发送纠偏提示词（Steer）或留给人工处理。

## 方式一：独立后台浏览器模式（推荐，不占用日常浏览器）

### 为什么不用 Playwright？
直接使用 Playwright / Puppeteer 启动登录窗口容易被 Google 登录风控拦截（提示“此浏览器或应用可能不安全”）。本模式的后台守护进程（`daemon/`）采用**零第三方依赖的原生双阶段方案**：

1. **纯净原生登录阶段（零检测）**：`npm run login`（或 Dashboard 点击「打开纯净登录窗口」）直接拉起本机已安装的原生 Chrome / Edge / Brave，**仅传入独立的 `--user-data-dir=./data/browser-profile`**，**不附加任何 `--remote-debugging-port`、不附加 Playwright/WebDriver、不注入任何脚本**。Google 登录完全等同于普通用户打开全新配置文件，支持 2FA / Passkey，且绝不干扰你的日常浏览器。
2. **后台隐藏常驻阶段（凭证持久化）**：登录一次并关闭窗口后，完整登录凭证持久化保存在 `./data/browser-profile/`。随后以 `--headless=new` 在后台隐藏运行，并通过内置零依赖轻量 CDP 客户端直接调用 `Runtime.evaluate`（不调用 `Runtime.enable`，避免触发 CDP 检测）持续扫描并执行审批。

### 快速开始（需要 Node.js >= 18，无需 `npm install`）

```bash
# 1. 首次运行：弹出纯净原生浏览器窗口完成一次 Google 登录，登录成功看到会话列表后关闭窗口即可
npm run login

# 2. 启动后台隐藏常驻服务 + 本地 Web Dashboard
npm start
```

- 打开本地控制台：`http://127.0.0.1:3789`
- 在 **API, Browser & Safety Settings** 中填入 OpenCode Go 或 OpenAI 兼容 API Key 并点击 **Test LLM API** 验证。
- 点击 **Enable Auto-Monitor** 开启自动审批。
- 随时可在控制台点击 **查看后台截图** 检查隐藏浏览器画面；若未来登录态过期，控制台会自动提示并支持一键重新打开 **纯净登录窗口**。

### 后台长期常驻（可选）

```bash
pm2 start daemon/index.js --name gemini-task-auto -- --background --auto-enable
pm2 save
```

---

## 方式二：Chrome 扩展模式（原版）

1. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库根目录。
3. 点击工具栏扩展图标 → **Open Dashboard** 配置 API Key，保持一个已登录的 `https://gemini.google.com/app` 标签页打开并启用开关即可。

## 精确匹配的 Gemini 真实 DOM 结构

- **侧边栏会话列表**：`gem-nav-list-item[data-test-id="conversation"]`（读取 `data-conversation-id`、`.title-text` 和 `a[href*="/app/"]`）
- **待审批任务标记**：会话内的 `mat-icon[fonticon="flag"], mat-icon[data-mat-icon-name="flag"]`（位于 `<remy-goal-status-badge>` 内）
- **允许按钮**：`gem-button.primary-button button`（匹配文本 `允许` / `Allow` 等可配置标签，同时识别同容器内的取消/拒绝按钮）

## 核心功能

1. **自动发现并切换 Flag 会话**：开启后定期扫描左侧会话列表，发现带 `flag` 图标的非当前会话时自动点击切换。
2. **双模式审批**：
   - **`review` 模式（默认）**：调用 LLM API 审查确认卡片与最近上下文，返回结构化 JSON 决策：
     - `approve`（且风险不超过 `maxAutoApproveRisk`）：自动点击 **允许 / Allow**；
     - `steer`：先点击取消/拒绝（可配置），再自动向 Gemini 输入框发送纠偏指令；
     - `reject`（或 API 异常时的默认 fail-safe）：不点击，留给人工处理并记录审计日志。
   - **`direct` 模式**：不调用 API，延迟后直接点击 **允许 / Allow**。
3. **两种 LLM API 配置方式**：
   - **OpenCode Go 订阅**：默认端点 `https://opencode.ai/zen/go/v1/chat/completions`，自动附带 `x-opencode-session` 请求头并自动去除 `opencode-go/` 模型前缀。
   - **OpenAI 兼容 Chat Completions API**：自定义 `API Key`、`Base URL` 和 `Model`。

## License

[MIT](LICENSE)
