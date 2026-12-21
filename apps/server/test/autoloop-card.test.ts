import assert from "node:assert/strict";
import { test } from "node:test";
import { humanizeCard } from "../../web/src/autoloop.ts";
import type { CardView } from "../../web/src/autoloop.ts";

function card(text: string, kind: string): CardView {
  return { id: 1, title: "中台卡片", text, options: [], status: "open", agent: "", rule: "", kind, about: "" };
}

const endpoint = 'Eligibility check failed: Get "https://www.googleapis.com/oauth2/v2/userinfo": ';

test("OAuth userinfo transport failures show network recovery guidance", () => {
  for (const reason of ["EOF", "unexpected EOF", "ECONNRESET", "connection reset", "TLS handshake failed",
    "timed out", "timeout", "ETIMEDOUT", "ECONNREFUSED", "context deadline exceeded",
    "fetch failed", "network unavailable", "proxy error", "超时", "连不上"]) {
    const raw = reason === "timeout" ? "GET /oauth2/v2/userinfo: timeout" : endpoint + reason;
    const result = humanizeCard(card(raw, "ask"));
    assert.match(result.plainSummary, /代理或网络瞬态断连/, reason);
    assert.match(result.actionHint ?? "", /检查代理与网络连接.*「已处理」重试/, reason);
    assert.equal(result.rawDetail, raw);
  }
});

test("explicit credential failures retain authentication guidance", () => {
  for (const reason of ["401 unauthorized", "403", "forbidden", "invalid api key", "token expired", "登录态已过期"]) {
    const result = humanizeCard(card(endpoint + reason, "ask"));
    assert.match(result.plainSummary, /模型鉴权失败/, reason);
    assert.match(result.actionHint ?? "", /检查密钥配置或完成登录/, reason);
  }
  assert.match(humanizeCard(card("proxy returned 403 forbidden", "notice")).plainSummary, /模型鉴权失败/);
});

test("network retry card retains retry timing, ordinary proxy question stays actionable as written", () => {
  const result = humanizeCard(card("连续 3 次自动处理没跑完：ECONNRESET，12:30 会自动重试", "notice"));
  assert.match(result.plainSummary, /已连续失败 3 次.*代理或网络瞬态断连/);
  assert.match(result.actionHint ?? "", /「已处理」重试.*12:30/);
  const question = "是否需要登录才能为 proxy 设置超时？";
  const ask = humanizeCard(card(question, "ask"));
  assert.equal(ask.plainSummary, question);
  assert.equal(ask.actionHint, null);
});
