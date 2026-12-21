# pstack Auto-Verification Protocol

遵循 xAI `poteto` (`pstack`) 原则：**验证而非写代码，才是 AI 编程的真正瓶颈。**

1. **Repro First（修 Bug 场景）**：修改业务代码前，先用脚本或测试稳定复现故障；修复后再运行同一校验确认翻绿。
2. **Behavior Over Implementation**：验证真实外部行为（HTTP 返回、文件产物、页面渲染与 Console 零报错、自定义脚本退出码），而不只看单元测试绿灯。
3. **Reusable Project Proof**：项目缺少可复用验收脚本时，优先在项目内 `.agent-verify/` 目录沉淀最小化校验脚本（支持多次复用），把规矩写进代码库而不是反复口头提醒。
4. **Evidence Packet**：所有验收结果必须落盘为客观证据（命令日志、退出码、截图路径），供异源红队审查与 Web 控制台展示。
5. Stage 3 每次运行验收命令前会清空本轮的 `REMIO_PROOF_DIR`。将当前页面截图及报告写入该目录，可在 `REMIO_PROOF_MANIFEST` 写入如 `{"round":1,"artifacts":[{"kind":"screenshot","label":"验收页面","path":"page.png"}]}` 的清单。轮次取自 `Number(process.env.REMIO_ROUND)`，线程由 `REMIO_THREAD_ID` 标识。条目支持 screenshot、report 和 log，路径相对于证据目录。省略清单时按扩展名扫描。启用 `requiresBrowserProof` 时，至少提交一张本轮真实浏览器截图。
6. 在 Remio 仓库运行 `node scripts/remio-visual-proof.ts --url http://127.0.0.1:5173 --wait-selector "#app"`。其他项目使用该脚本的绝对路径，保留项目工作目录。需要启动服务时加 `--boot "npm run dev" --ready-url http://127.0.0.1:5173`，命令由可执行文件和参数组成。默认视口为 1440x900，移动布局可用 `--viewport 390x844`。按页面需要设置 `--wait-ms 500`。仅在任务明确允许时使用 `--allow-middle-dot`。可用 `REMIO_BROWSER_PATH` 指定本机 Edge 或 Chrome。
7. 自验器将当前视口 PNG、`visual-proof-report.json` 和 P2-1 `manifest.json` 写入 `REMIO_PROOF_DIR`，独立运行时可用 `--out` 指定目录。断言失败仍保留截图与报告，命令退出码为 1。逐项检查控制台、异常、浏览器日志、HTTP 状态及加载失败、页面宽度与 `U+00B7` 检测，并打开截图核对布局、遮挡、裁切和目标内容。将报告与对应截图一并交给红队复核。
