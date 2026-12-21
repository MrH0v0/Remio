<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/remio-logo-dark.svg">
  <img src="apps/web/public/remio-logo.svg" width="52" height="52" alt="Remio">
</picture>

# Remio

跑在本机（Windows / Node.js 24+）的多 Agent 开发工作台。

平时直接在终端里跑 `codex`、`agy`、`claude` 这类命令行 Agent，有几个常见麻烦：模型嘴上说“改好了”但没真跑验收；跑偏了没人盯着就一直空转烧额度；改动直接落在主工作区，多个任务没法并行，合并前也很难按原始需求一条条核对。

Remio 把这些环节收进一个只监听 `127.0.0.1` 的本机 Web 控制台。底层的任务调度、会话挂起与卡片回调交给内置的 `agent-autoloop`，Remio 自己负责把每个任务放进独立 Git worktree，把定验收条件、现场督工、本机实跑验收、红队复核和合并前 Diff 批注返工串起来；平时不需要守着，真遇到需求歧义或环境阻塞才发卡片问你。

## 主要功能

### 单任务流水线

`规划 → Worktree 执行与督工 → 实跑验收与红队审查 → Diff 批注与合并`

提一条自然语言需求后，规划角色先只读检查仓库，产出结构化的 `Mandate`（目标、预计涉及文件、不做项、可验证的 `doneChecks` 和本机 `verifyCommand`）。可以设成先审批计划再动工，也可以直接自动往下跑。

Worker 在独立的分支和 worktree 里改代码，不碰主工作区。每轮结束时，宿主抓真实的 `git status`、`git diff`、文件指纹和完整输出回执交给督工看，不盲信模型的口头汇报；如果停滞或跑偏，督工可以继续推进、定向纠偏、切换更强模型，或者停机弹卡片向人确认。

督工放行后，宿主先在本机跑验收命令（涉及前端页面时一并落盘浏览器截图与诊断），再由审查角色对照原始需求、Diff 和真实输出逐条核验 `doneChecks`。只对阻断缺陷打回重做；对某条检查拿不准时只针对该条发起只读补验，普通建议不会触发额外返工。

审查通过后，可以在页面里看 Diff 并直接按行写批注打回修改；合并前做主工作区预检（工作区有未提交改动时可选拒绝、自动 `stash` 后恢复或先提交）。每次合并与打回攒下的经验和规则，会自动写入目标仓库的 `.remio/constitution.md` 与 `.remio/lessons.jsonl`，后面新任务继续用。

### 过夜长跑（Night Shift）

适合把一个较大的目标拆成一串可独立验收的子任务，统一推到一条独立的过夜集成分支上：

- 规划时为每个子任务标明 `dependsOn` 依赖和 `touchedAreas` 文件域；依赖已就绪且文件域互不重叠的子任务可以并行跑（支持配置 1 到 4 路并发与高峰期限流），合入前拦截越界修改兄弟任务文件域的改动。
- 合入集成分支遇到冲突时，会拉起专门的收口任务解决冲突并重跑原验收命令，不吞掉已合入的改动。
- 自带截止时间上限和连续失败熔断，结束后生成晨间战报（`report.md`），睡醒审完再决定要不要合回主分支。

### 双模型只读刺探（Council）

动手大改之前不想只听一个模型的一面之词，可以开一次只读刺探。两个模型在不改业务代码的前提下走两轮：首轮各自盲写方案，并给出一条成本最低、足以推翻自己建议的“可证伪观察”；次轮互看首轮原文，挑出对方盲区、认领被击中的问题并收敛建议。看中方案后可以直接转成单任务或过夜队列。

### 页面验收画布（Stage）

访问 `/stage` 可以把本地开发服务挂进一块可视化画布里做多维检查：

- 同时摆出多个视口、亮暗主题和色觉模拟滤镜，支持同步跳转与交互，也能拖入参考图做洋葱皮叠图对比。
- 看到页面不对的地方，直接点选元素打 Pin 写批注；Remio 会记录 CSS 选择器、计算样式并自动裁切元素截图，支持带回线程让 Worker 返工。
- 通过 CDP 跑多页审计，检查控制台错误、未捕获异常、网络失败、横向溢出、基础可访问性问题，以及相对基线页的颜色、字体、字号、圆角、阴影与内边距样式漂移。
- 自带 MCP Server（[scripts/remio-stage-mcp.ts](scripts/remio-stage-mcp.ts)），暴露附着站点、排布视口、截图、审计和读写 Pin 等工具，可以连到运行中的 Remio，也可以单独启动。

### 其他本机能力

- 飞书遥控：配好本机 `lark-cli` 和飞书通道后，可在私聊发口令查状态、看账单和最新过夜战报，或直接新建任务、开过夜、起刺探、发合并确认卡。
- 用量与成本监控：按模型与提供商汇总 Token、缓存命中率和估算费用，对按量付费模型支持单轮预算软上限和缓存命中骤降告警。
- 语音提示：7 个状态语音槽（计划待审、待合并、需人工介入、任务失败、过夜完成、过夜熔断、刺探完成），支持网页播报与关闭网页时的 Windows 后台播报，配置方式见 [voices/README.md](voices/README.md)。

## 本地运行

需要 Windows、Git、Node.js 24+，以及至少一个本机已登录的命令行 Agent（如 `agy`、`codex` 或 `claude`）。

```powershell
git clone https://github.com/MrH0v0/Remio.git
cd Remio
npm ci
npm --prefix apps/web ci
npm run build:web
npm start
```

Windows 下也可以直接运行 `start-remio.cmd`（前端未构建时会自动执行 `npm run build:web`，服务就绪后自动打开浏览器）。

服务默认只绑定 `127.0.0.1`：

- 主工作台：`http://127.0.0.1:3380`
- Stage 画布：`http://127.0.0.1:3380/stage`
- 健康检查：`http://127.0.0.1:3380/api/health`

端口可通过环境变量 `REMIO_PORT` 或参数 `--port <端口>` 修改，数据目录可通过 `REMIO_DATA_DIR` 指定。

### 中台与模型配置

仓库已经内置 [vendor/agent-autoloop](vendor/agent-autoloop) 调度中台和 [plugins/agy](plugins/agy) 插件。

如果本机还没装过独立的 `agent-autoloop`（不存在 `~/.agent-autoloop/config.json`，且未设置 `AGENT_AUTOLOOP_HOME` 或 `AGENT_AUTOLOOP_RULES`），`npm start` 会自动在 `~/.remio/autoloop` 初始化配置与默认 Agent 映射，并随进程拉起内置中台（默认 `127.0.0.1:3350`）。如果本机已经装好并运行着外置 `agent-autoloop`，Remio 会直接复用外置中台，不重复启动内置实例。

默认生成的角色槽位见 [scripts/start.mjs](scripts/start.mjs) 和 [apps/server/src/types.ts](apps/server/src/types.ts)（按量付费的 Claude 默认不会自动派单，除非手动指定）。如果你只装了其中一部分 CLI，或者要换成自己实际使用的模型名，直接修改 `~/.remio/autoloop/rules.json`（或外置中台的 `rules.json`）中的 `agents` 即可。

## 进阶用法

### Stage 接入 MCP

支持 Codex CLI、Antigravity (AGY) 和 Claude Code，运行下面命令即可打印对应配置：

```powershell
node scripts/remio-stage-mcp.ts --help
```

默认先尝试附着到运行中的 Remio（`REMIO_STAGE_URL` 或 `http://127.0.0.1:3380`），连不上或传入 `--standalone` 时自动起一个本机独立 Stage 服务。

### Windows 后台开机自启

如需把 Remio 服务端注册为当前用户的登录计划任务（日志写入 `~/.remio/logs/remio-server.log`）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-remio-daemon.ps1
```

脚本支持 `-Port` 和 `-DryRun` 参数，卸载运行 [scripts/uninstall-remio-daemon.ps1](scripts/uninstall-remio-daemon.ps1)。该守护入口直接启动 `apps/server/src/server.ts`，适合搭配已常驻运行的 `agent-autoloop` 使用。

## 目录结构与开发

| 目录 | 说明 |
| --- | --- |
| [apps/server](apps/server) | Node 24 原生 TS 服务端、编排器、Night Shift、Council 与 Stage 后端 |
| [apps/web](apps/web) | React + Vite Web 控制台与 Stage 画布 |
| [prompts](prompts) | 规划、督工、审查、过夜拆解与刺探角色提示词 |
| [plugins/agy](plugins/agy) | Antigravity CLI (`agy`) 适配插件 |
| [vendor/agent-autoloop](vendor/agent-autoloop) | 内置的任务调度中台 |
| [scripts](scripts) | 启动入口、Windows 守护脚本、Stage MCP 与视觉自验工具 |

本地开发前端时先用 `npm start`（或外置中台已运行时用 `npm run dev:server`）启动后端，另开终端跑 Vite（默认监听 `http://127.0.0.1:5173`，`/api` 代理到 `3380`）：

```powershell
npm run dev:web
```

类型检查与测试：

```powershell
npm run typecheck
npm run typecheck:web
npm test
```

License: [MIT](LICENSE)
