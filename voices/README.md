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

1. **打开 Remio 网页时**：通过实时 SSE 推送到浏览器播报，多标签页自动去重不回声；未放自定义语音的槽位默认播放区分场景的内置轻提示音（可在设置中关闭）。
2. **关闭网页时**：如开启「网页未打开时由本机后台播报」，Windows 后台服务会直接播放对应槽位的自定义语音文件。
