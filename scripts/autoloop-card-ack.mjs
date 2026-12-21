// Zero-token ack runner for agent-autoloop "Remio 决策" interactive cards.
// Remio consumes the decision directly from autoloop's /v1/stream and /v1/state;
// this script simply settles the card from "decided" to "done" so Feishu turns green.
process.stdout.write("已转交 Remio 编排器继续处理\n");
