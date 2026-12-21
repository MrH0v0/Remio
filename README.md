<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/remio-logo-dark.svg">
    <img src="apps/web/public/remio-logo.svg" width="104" height="104" alt="Remio">
  </picture>
</p>

<h1 align="center">Remio</h1>
<p align="center">在本地把开发任务交给多个 Agent，在合并前看清改了什么、怎么验的、还有什么没解决。</p>
<p align="center"><a href="#运行工作台">运行工作台</a> · <a href="#接入-agent">接入 Agent</a> · <a href="#一起开发">一起开发</a> · <a href="LICENSE">MIT</a></p>

## 一条任务怎么走

例如，给项目提一个需求「导出 CSV 时跳过空行，保留中文文件名」。

1. **规划**。确认目标、改动范围和验收命令，把两个行为分别写成可检查的条件。
2. **执行**。Worker 可以在独立的 Git worktree 中修改代码，督工根据实际进展决定继续执行或送验。
3. **验收与审查**。Remio 运行验收命令。红队结合原始需求、差异和证据复核。如果对中文文件名仍有具体疑点，可以单独发起补验。普通建议不会触发额外一轮。
4. **交付**。查看改动和验收证据，按需批注返工或合并。检查未通过时，Worker 会收到失败项。

还可以用 **Stage** 并排检查本地页面，用 **Council** 收集不同模型的只读意见，或用 **Night Shift** 按依赖顺序推进多项任务。

## 运行工作台

以 Windows、Git、Node.js 24+ 和 npm 为开发环境。在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/MrH0v0/Remio.git
cd Remio
npm ci
npm --prefix apps/web ci
npm run build:web
npm start
```

打开 [工作台](http://127.0.0.1:3380/) 或 [Stage](http://127.0.0.1:3380/stage)。服务只监听本机。未接入模型时也可以打开界面，访问 [健康检查](http://127.0.0.1:3380/api/health) 确认服务状态。

## 接入 Agent

**完整任务执行依赖单独安装的 `agent-autoloop` 中台及已登录的模型工具。** 本仓库不包含中台、账号或密钥。

- 启动 Remio 前，先在本机配置并启动中台。Remio 从用户目录下的 `.agent-autoloop/config.json` 读取连接配置，通过 `rules.json` 同步任务规则。可对照[连接代码](apps/server/src/autoloop-client.ts)和[规则同步代码](apps/server/src/workspace-sync.ts)。
- 中台需要配置对应的 Agent 名称，例如规划所用的 `gemini-neon`、执行可用的 `codex-sol` 和定向补验所用的 `codex-astra-max`。完整列表见 [AgentId](apps/server/src/types.ts)。
- 先用一个有初始提交的测试仓库试跑。任务会读写项目、运行验收命令并可能消耗模型额度。只在可信项目上运行，合并前核对差异和验证结果。

## 一起开发

服务端位于 [apps/server](apps/server)，React 界面位于 [apps/web](apps/web)，角色指令位于 [prompts](prompts)。前端开发时保持服务端运行，在另一个终端执行 `npm run dev:web`，打开 [Vite 开发页面](http://127.0.0.1:5173/)。

```powershell
npm run typecheck
npm run typecheck:web
npm test
```

部分集成用例需要本机浏览器或创建链接的权限。提交 PR 时说明改动解决了哪个问题、怎么复现、实际运行了哪些测试。涉及界面时附上截图。欢迎通过 [Issues](https://github.com/MrH0v0/Remio/issues) 讨论需求。

请勿提交本机配置、密钥、任务记录或私人语音。分享日志和截图前，先去掉项目路径、对话内容和身份信息。
