# 第三方组件与致谢

## agent-autoloop

感谢 **数字生命卡兹克** 开发并开源 [agent-autoloop](https://github.com/KKKKhazix/agent-autoloop)。Remio 使用它分发事件、执行任务和处理决策卡片。

Copyright (c) 2026 数字生命卡兹克

[内置源码](vendor/agent-autoloop/) 来自 [b9065d0b4feb37b694359803c1335c98888ce177](https://github.com/KKKKhazix/agent-autoloop/tree/b9065d0b4feb37b694359803c1335c98888ce177)，适用上游的 [MIT License](vendor/agent-autoloop/LICENSE)。完整版权声明与许可文本保存在该目录内，分发时请一并保留。

[原版快照](https://github.com/MrH0v0/Remio/tree/b493c3cae4687941de0e7b0289216d1a2746c14a/vendor/agent-autoloop) 与上游一致。Remio 在 `host/command.ts` 和 `host/files.ts` 增加了 Windows 私有目录权限设置对 PowerShell 7 的支持。

[Remio 启动入口](scripts/start.mjs)和 [Antigravity CLI 适配器](plugins/agy/agent.ts) 由 Remio 单独提供，适用[本项目的 MIT License](LICENSE)。
