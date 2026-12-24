# Remio 语音槽目录 (`voices/`)

把你在 ElevenLabs 生成的语音文件放到这个目录，按下方**槽位文件名**命名即可立即生效（无需重启 Remio 服务）；也可以直接在 Remio Web 控制台左上角点**喇叭图标**上传或试听。

支持格式：`.mp3`（推荐，ElevenLabs 默认导出）、`.wav`、`.ogg`、`.m4a`、`.webm`。

> voices 目录仅跟踪本说明文件。请将自定义语音和设置保留在本机，不要强制提交。

## 语音槽清单

| 槽位 ID | 推荐文件名 | 触发场景 |
| --- | --- | --- |
| `task_ready` | `task_ready.mp3` | 单任务通过验收与红队复审，进入「待合并」 |
| `plan_approval` | `plan_approval.mp3` | 单任务或过夜队列规划完成，进入「待审批」 |
| `human_needed` | `human_needed.mp3` | 单任务进入「需人工介入」（待答复卡片或补充验收命令） |
| `task_failed` | `task_failed.mp3` | 单任务异常失败（不含手动取消）或只读刺探失败 |
| `nightshift_completed` | `nightshift_completed.mp3` | 过夜长跑队列结束，晨间战报已生成 |
| `nightshift_paused` | `nightshift_paused.mp3` | 过夜长跑触发熔断/超时暂停（不含手动暂停）或异常失败 |
| `council_completed` | `council_completed.mp3` | 双模型只读刺探完成，综合建议已输出 |

## 播报机制

1. **本机优先播报（默认推荐）**：开启「由本机直接播报自定义语音」时，只要槽位有自定义语音文件，Windows 后台服务直接按队列播报，不受浏览器后台休眠、静音或自动播放策略拦截，也不会多标签页重复回声。
2. **浏览器播报 / 空槽提示音**：未放自定义语音的槽位或关闭本机播报时，通过实时 SSE 推送到浏览器播报（支持多标签页去重）；如浏览器拦截自动播放，会自动回退到本机播报。
