import type { CouncilRecord, NightShiftRecord, ProjectRecord, ThreadRecord } from "./types.ts";
import type { UsageWindowReport } from "./usage-analytics.ts";

export interface FeishuCardElement {
  tag: string;
  [key: string]: unknown;
}

export interface FeishuCard {
  schema: "2.0";
  config: {
    update_multi: true;
    width_mode: "default" | "compact" | "fill";
    summary?: { content: string };
  };
  header: {
    title: { tag: "plain_text"; content: string };
    subtitle?: { tag: "plain_text"; content: string };
    template: string;
    text_tag_list?: Array<{ tag: "text_tag"; text: { tag: "plain_text"; content: string }; color: string }>;
  };
  body: {
    direction: "vertical";
    padding: string;
    vertical_spacing: string;
    elements: FeishuCardElement[];
  };
}

export type FeishuMessagePayload =
  | { kind: "markdown"; markdown: string }
  | { kind: "card"; card: FeishuCard };

const MAX_LONG_TEXT = 6000;

function trimLongText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_LONG_TEXT) return trimmed;
  return trimmed.slice(0, MAX_LONG_TEXT).trimEnd() + "\n\n（内容较长，完整报告请在 Remio 桌面端查看）";
}

function escapeInline(text: string): string {
  return text.replace(/[`*~\[\]<>]/g, ch => `&#${ch.charCodeAt(0)};`);
}

export function formatTokenCount(tokens: number): string {
  return Math.max(0, Math.round(tokens)).toLocaleString("en-US");
}

function md(content: string, extra: Record<string, unknown> = {}): FeishuCardElement {
  return { tag: "markdown", content, ...extra };
}

function hr(): FeishuCardElement {
  return { tag: "hr" };
}

function metricColumn(label: string, value: string, valueColor?: string): FeishuCardElement {
  const styledValue = valueColor ? `<font color='${valueColor}'>**${value}**</font>` : `**${value}**`;
  return {
    tag: "column",
    width: "weighted",
    weight: 1,
    vertical_align: "center",
    padding: "8px 6px",
    background_style: "grey-100",
    elements: [
      md(`<font color='grey'>${label}</font>`, { text_align: "center", text_size: "notation" }),
      md(styledValue, { text_align: "center", text_size: "heading-4" }),
    ],
  };
}

function metricRow(items: Array<{ label: string; value: string; color?: string }>): FeishuCardElement {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: items.map(item => metricColumn(item.label, item.value, item.color)),
  };
}

function makeCard(
  title: string,
  template: string,
  elements: FeishuCardElement[],
  options: { subtitle?: string; summary?: string; tag?: { text: string; color: string } } = {},
): FeishuMessagePayload {
  return {
    kind: "card",
    card: {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
        ...(options.summary ? { summary: { content: options.summary } } : {}),
      },
      header: {
        title: { tag: "plain_text", content: title },
        ...(options.subtitle ? { subtitle: { tag: "plain_text", content: options.subtitle } } : {}),
        template,
        ...(options.tag
          ? { text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: options.tag.text }, color: options.tag.color }] }
          : {}),
      },
      body: {
        direction: "vertical",
        padding: "12px 12px 16px 12px",
        vertical_spacing: "medium",
        elements,
      },
    },
  };
}

export function markdownReply(markdown: string): FeishuMessagePayload {
  return { kind: "markdown", markdown };
}

export function buildHelpCard(): FeishuMessagePayload {
  return makeCard(
    "Remio 飞书指令",
    "blue",
    [
      md([
        "**查询信息**",
        "- `帮助` / `help` / `/help`　查看口令",
        "- `状态` / `status` / `/status`　查看任务与过夜进度",
        "- `账单` / `用量`　查看今日与近 7 天支出",
        "- `项目`　查看已登记项目与默认分支",
        "- `战报`　查看最近的过夜摘要",
      ].join("\n")),
      hr(),
      md([
        "**发起协作**",
        "- `新建任务 项目名：需求`（例：`新建任务 Remio：修复搜索`）",
        "- `开过夜 项目名：总目标`（例：`开过夜 Remio：整理测试`）",
        "- `刺探 / 圆桌 项目名：问题`（例：`刺探 Remio：搜索最值得改哪里`）",
        "- `合并 ID前缀或标题关键词`（例：`合并 修复搜索`，再点卡片确认）",
      ].join("\n")),
      md("<font color='grey'>提示：省略项目名时默认使用最近活跃项目。</font>", { text_size: "notation" }),
    ],
    { subtitle: "私聊发送口令即可远程调度 Remio", summary: "Remio 飞书指令帮助" },
  );
}

export function buildStatusCard(input: {
  activeCount: number;
  awaitingApprovalCount: number;
  blockedCount: number;
  readyThreads: ThreadRecord[];
  activeShifts: NightShiftRecord[];
  todayCostUsd: number | null;
}): FeishuMessagePayload {
  const elements: FeishuCardElement[] = [
    metricRow([
      { label: "活跃线程", value: String(input.activeCount), color: input.activeCount > 0 ? "blue" : undefined },
      { label: "待审批", value: String(input.awaitingApprovalCount), color: input.awaitingApprovalCount > 0 ? "orange" : undefined },
      { label: "待人工", value: String(input.blockedCount), color: input.blockedCount > 0 ? "red" : undefined },
      { label: "待合并", value: String(input.readyThreads.length), color: input.readyThreads.length > 0 ? "green" : undefined },
    ]),
  ];

  if (input.readyThreads.length) {
    elements.push(hr(), md([
      "**待合并线程**",
      ...input.readyThreads.map(t => `- \`${t.id.slice(0, 8)}\` ${escapeInline(t.title)}`),
    ].join("\n")));
  }

  const shiftLines = input.activeShifts.length
    ? input.activeShifts.map(s => `- ${escapeInline(s.title)}　\`${s.items.filter(i => i.status === "completed").length}/${s.items.length}\``)
    : ["<font color='grey'>当前无运行中的过夜队列</font>"];
  elements.push(hr(), md([`**过夜队列（${input.activeShifts.length}）**`, ...shiftLines].join("\n")));

  const costLine = input.todayCostUsd !== null
    ? `**今日 API 等价支出**：\`$${input.todayCostUsd.toFixed(4)}\``
    : "<font color='grey'>今日支出暂不可用</font>";
  elements.push(hr(), md(costLine));

  const template = input.blockedCount > 0 ? "orange" : "blue";
  const summary = `活跃 ${input.activeCount} / 待审批 ${input.awaitingApprovalCount} / 待人工 ${input.blockedCount} / 待合并 ${input.readyThreads.length}`;
  return makeCard("Remio 运行状态", template, elements, { summary });
}

function buildUsageSection(label: string, report: UsageWindowReport): FeishuCardElement[] {
  const rows = report.byProvider.length
    ? report.byProvider.map(row =>
      `- **${escapeInline(row.label)}**：\`$${row.apiCostUsd.toFixed(4)}\`　Token \`${formatTokenCount(row.totalTokens)}\`　缓存 \`${(100 * row.cacheHitRate).toFixed(1)}%\``)
    : ["<font color='grey'>暂无供应商明细</font>"];
  return [
    md(`**${label}**`),
    metricRow([
      { label: "API 等价支出", value: `$${report.summary.apiCostUsd.toFixed(4)}`, color: "indigo" },
      { label: "总 Token", value: formatTokenCount(report.summary.totalTokens) },
      { label: "缓存命中率", value: `${(100 * report.summary.cacheHitRate).toFixed(1)}%`, color: "green" },
    ]),
    md(rows.join("\n")),
  ];
}

export function buildUsageCard(today: UsageWindowReport, week: UsageWindowReport): FeishuMessagePayload {
  return makeCard(
    "API 用量与账单",
    "indigo",
    [
      ...buildUsageSection("今日", today),
      hr(),
      ...buildUsageSection("近 7 天", week),
    ],
    {
      subtitle: "按 API 等价口径估算",
      summary: `今日 $${today.summary.apiCostUsd.toFixed(4)} / 近 7 天 $${week.summary.apiCostUsd.toFixed(4)}`,
    },
  );
}

export function buildProjectsCard(projects: ProjectRecord[]): FeishuMessagePayload {
  return makeCard(
    "已登记项目",
    "wathet",
    [
      md(projects.map(p => `- **${escapeInline(p.name)}**　<text_tag color='blue'>${escapeInline(p.defaultBranch ?? "未设默认分支")}</text_tag>`).join("\n")),
      md("<font color='grey'>发指令时可省略项目名，默认使用排在最前的最近活跃项目。</font>", { text_size: "notation" }),
    ],
    { subtitle: `共 ${projects.length} 个项目`, summary: `已登记 ${projects.length} 个项目` },
  );
}

export function buildNightShiftReportCard(shift: NightShiftRecord): FeishuMessagePayload {
  const counts = { completed: 0, merge_conflict: 0, failed: 0, skipped: 0, pending: 0, running: 0 };
  for (const item of shift.items) counts[item.status]++;
  const summaryText = trimLongText(shift.morningSummary || "早安战报尚未生成");
  const template = counts.failed > 0 || counts.merge_conflict > 0 ? "orange" : "green";
  return makeCard(
    `过夜战报：${shift.title}`,
    template,
    [
      metricRow([
        { label: "总计", value: String(shift.items.length) },
        { label: "完成", value: String(counts.completed), color: "green" },
        ...(counts.merge_conflict > 0 ? [{ label: "待合并冲突", value: String(counts.merge_conflict), color: "orange" as const }] : []),
        { label: "失败", value: String(counts.failed), color: counts.failed > 0 ? "red" : undefined },
        { label: "跳过", value: String(counts.skipped) },
      ]),
      md(`<font color='grey'>待执行 ${counts.pending}　执行中 ${counts.running}</font>`, { text_size: "notation" }),
      hr(),
      md(summaryText),
    ],
    {
      subtitle: `子项总计 ${shift.items.length}，完成 ${counts.completed}${counts.merge_conflict > 0 ? `，待合并冲突 ${counts.merge_conflict}` : ""}，失败 ${counts.failed}`,
      summary: `过夜战报：${shift.title}`,
    },
  );
}

export function buildCouncilReportCard(council: CouncilRecord): FeishuMessagePayload {
  if (council.status === "failed") {
    return makeCard(
      `刺探失败：${council.title}`,
      "red",
      [md(trimLongText(council.error || "未收到完整结果"))],
      { summary: `刺探失败：${council.title}` },
    );
  }
  const body = trimLongText((council.synthesis ?? "").replace(/^##\s+(.+)$/gm, "**$1**"));
  return makeCard(
    `刺探完成：${council.title}`,
    "turquoise",
    [
      md(body || "暂无结论摘要"),
      hr(),
      md("<font color='grey'>继续立项可发送 `新建任务 项目名：需求` 或 `开过夜 项目名：目标`。</font>", { text_size: "notation" }),
    ],
    { summary: `刺探完成：${council.title}` },
  );
}

function sanitizeCardValue(value: unknown, sanitize: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map(item => sanitizeCardValue(item, sanitize));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = k === "content" && typeof v === "string" ? sanitize(v) : sanitizeCardValue(v, sanitize);
  }
  return out;
}

export function sanitizeFeishuPayload(
  payload: FeishuMessagePayload,
  sanitize: (text: string) => string,
): FeishuMessagePayload {
  if (payload.kind === "markdown") return { kind: "markdown", markdown: sanitize(payload.markdown) };
  return { kind: "card", card: sanitizeCardValue(payload.card, sanitize) as FeishuCard };
}

export function extractPayloadText(payload: FeishuMessagePayload): string {
  if (payload.kind === "markdown") return payload.markdown;
  const parts: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [k, v] of Object.entries(value)) {
      if (k === "content" && typeof v === "string") parts.push(v);
      else visit(v);
    }
  };
  visit(payload.card.header);
  visit(payload.card.body);
  return parts.join("\n");
}
