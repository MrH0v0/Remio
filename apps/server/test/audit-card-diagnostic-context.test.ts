import assert from "node:assert/strict";
import { test } from "node:test";
import { humanizeCard, readCards } from "../../web/src/autoloop.ts";
import type { CardView } from "../../web/src/autoloop.ts";

function notice(text: string): CardView {
  return { id: 1, title: "执行异常", text, options: [], status: "open", agent: "", rule: "", kind: "notice", about: "" };
}

test("request identifiers and URL contents do not mask transport failures", () => {
  for (const text of [
    "ECONNRESET (trace 14290)",
    "req-42912: unexpected EOF",
    "trace 429: ECONNRESET",
    "HTTP 42912: ECONNRESET",
    'Get "https://example.test/oauth2/v2/userinfo/429": EOF',
    'Get "https://example.test/quota-exceeded?code=429": ECONNRESET',
    "quota service: unexpected EOF",
  ]) {
    const result = humanizeCard(notice(text));
    assert.match(result.plainSummary, /代理或网络瞬态断连/, text);
    assert.equal(result.rawDetail, text);
  }
});

test("explicit status and quota errors retain rate limit guidance", () => {
  for (const text of [
    "HTTP 429", "status 429", "code: 429", "429 Too Many Requests", "Too many requests",
    "rate limit", "rate_limit_exceeded", "quota exceeded", "insufficient quota",
    "insufficient balance", "请求被限流", "余额不足", "额度不足",
  ]) {
    assert.match(humanizeCard(notice(text)).plainSummary, /限流或余额\/额度不足/, text);
  }
});

test("explicit authentication errors survive unrelated request numbers", () => {
  for (const text of ["HTTP 401 (trace 14290)", 'GET "https://example.test/429": status 403']) {
    assert.match(humanizeCard(notice(text)).plainSummary, /模型鉴权失败/, text);
  }
});

test("a quota question retains the original prompt and choices", () => {
  const text = "是否要调整账号配额（quota）和 rate limit？";
  const options = ["保留当前配额", "调整配额"];
  const [card] = readCards({ seq: 1, agents: [], runs: [], cards: [{ kind: "ask", text, options }] });
  const result = humanizeCard(card);
  assert.equal(result.plainSummary, text);
  assert.equal(result.actionHint, null);
  assert.deepEqual(card.options, options);
});
