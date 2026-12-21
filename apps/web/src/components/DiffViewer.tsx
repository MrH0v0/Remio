import { Fragment, useMemo, useState } from "react";
import type { DiffReviewComment } from "../types.ts";

type DiffLineType = "add" | "del" | "context" | "hunk" | "meta";

interface DiffLine {
  type: DiffLineType;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

const MAX_LINES = 4000;

export function parsePatch(patch: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const raw = patch.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  for (const line of raw) {
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      inHunk = Boolean(match);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      lines.push({ type: "hunk", text: line, oldNo: null, newNo: null });
      continue;
    }
    if (line.startsWith("diff ")) inHunk = false;
    if (!inHunk || !/^[+ -]/.test(line)) {
      lines.push({ type: "meta", text: line, oldNo: null, newNo: null });
      continue;
    }
    if (line.startsWith("+")) {
      lines.push({ type: "add", text: line.slice(1), oldNo: null, newNo: newNo++ });
      continue;
    }
    if (line.startsWith("-")) {
      lines.push({ type: "del", text: line.slice(1), oldNo: oldNo++, newNo: null });
      continue;
    }
    lines.push({
      type: "context",
      text: line.startsWith(" ") ? line.slice(1) : line,
      oldNo: oldNo || null,
      newNo: newNo || null,
    });
    oldNo += 1;
    newNo += 1;
  }
  return lines;
}

interface ReviewControls {
  file: string;
  comments: DiffReviewComment[];
  onSave: (item: DiffReviewComment) => void;
  onDelete: (item: DiffReviewComment) => void;
}

export function DiffViewer({ patch, review }: { patch: string; review?: ReviewControls }) {
  const [editor, setEditor] = useState<{ index: number; text: string } | null>(null);
  const lines = useMemo(() => parsePatch(patch), [patch]);
  const truncated = lines.length > MAX_LINES;
  const shown = truncated ? lines.slice(0, MAX_LINES) : lines;

  if (!patch.trim()) {
    return <div className="diff-empty">这个文件没有可展示的文本改动</div>;
  }

  return (
    <div className="diff-viewer mono scroll-y">
      <div className="diff-lines">
        {shown.map((line, index) => {
          const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : line.type === "context" ? " " : "";
          const number = line.newNo ?? line.oldNo;
          const side = line.newNo === null ? "old" : "new";
          const item = review?.comments.find(c => c.file === review.file && c.line === number && c.side === side);
          const openEditor = () => setEditor({ index, text: item?.comment ?? "" });
          const content = (
            <>
              <span className="diff-gutter old">{line.oldNo ?? ""}</span>
              <span className="diff-gutter new">{line.newNo ?? ""}</span>
              <span className="diff-sign" aria-hidden="true">
                {sign}
              </span>
              <span className="diff-code">{line.text || " "}</span>
            </>
          );
          if (!review || number === null) return <div className="diff-line" data-type={line.type} key={index}>{content}</div>;
          return (
            <Fragment key={index}>
              <button type="button" className="diff-line" data-type={line.type} onClick={openEditor}
                aria-label={side + " 第 " + number + " 行：" + line.text}>
                {content}<span className="diff-annotate">{item ? "编辑" : "+ 批注"}</span>
              </button>
              {editor?.index === index ? (
                <form className="line-comment" onSubmit={event => {
                  event.preventDefault();
                  if (!editor.text.trim()) return;
                  review.onSave({ file: review.file, line: number, side, codeSnippet: line.text, comment: editor.text.trim() });
                  setEditor(null);
                }}>
                  <label>{side} 第 {number} 行批注
                    <textarea autoFocus className="input" rows={2} value={editor.text}
                      onChange={event => setEditor({ index, text: event.target.value })} />
                  </label>
                  <div className="merge-actions">
                    <button className="btn small primary" disabled={!editor.text.trim()}>保存批注</button>
                    <button type="button" className="btn small ghost" onClick={() => setEditor(null)}>取消</button>
                  </div>
                </form>
              ) : item && (
                <div className="line-comment">
                  <p>{item.comment}</p>
                  <div className="merge-actions">
                    <button type="button" className="btn small ghost" onClick={openEditor}>编辑</button>
                    <button type="button" className="btn small ghost" onClick={() => review.onDelete(item)}>删除</button>
                  </div>
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
      {truncated && <div className="diff-truncated">仅显示前 {MAX_LINES} 行，完整改动请在本地查看</div>}
    </div>
  );
}
