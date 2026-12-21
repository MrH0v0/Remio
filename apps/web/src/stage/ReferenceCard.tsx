import { GripVertical, ImageIcon, Layers, Trash2 } from "lucide-react";
import type { StagePane, StageReferenceCard } from "./stage-types.ts";

export const REFERENCE_CARD_WIDTH = 420;
export const REFERENCE_CARD_HEIGHT = 360;
export const REFERENCE_ACCEPT = "image/png,image/jpeg,image/webp";

export interface ReferenceAttachment {
  paneId: string;
  opacity: number;
}

export interface ReferenceCardProps {
  reference: StageReferenceCard;
  url: string;
  panes: readonly StagePane[];
  attachment?: ReferenceAttachment;
  onAttach: (attachment: ReferenceAttachment | undefined) => void;
  onDelete: () => void;
}

function formatSize(bytes: number) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
}

/** Design reference shown side by side on the canvas. It can snap onto any pane as an onion skin. */
export function ReferenceCard({ reference, url, panes, attachment, onAttach, onDelete }: ReferenceCardProps) {
  const opacity = attachment?.opacity ?? 50;
  return (
    <section className="stage-ref" style={{ height: REFERENCE_CARD_HEIGHT }} data-attached={attachment ? true : undefined}>
      <header className="stage-ref-head" data-drag-handle>
        <GripVertical size={13} className="stage-grip" />
        <ImageIcon size={13} />
        <span className="stage-ref-name ellipsis" title={reference.filename}>{reference.filename}</span>
        <span className="stage-ref-size mono">{formatSize(reference.size)}</span>
        <button type="button" className="stage-icon-btn small danger" onClick={onDelete} title="删除参考图" aria-label="删除参考图">
          <Trash2 size={12} />
        </button>
      </header>
      <div className="stage-ref-image">
        <img src={url} alt={reference.filename} draggable={false} />
      </div>
      <footer className="stage-ref-foot">
        <label className="stage-ref-attach" title="吸附到画板做洋葱皮比对">
          <Layers size={12} />
          <select
            value={attachment?.paneId ?? ""}
            onChange={event => onAttach(event.target.value ? { paneId: event.target.value, opacity } : undefined)}
          >
            <option value="">未吸附</option>
            {panes.map(pane => (
              <option key={pane.id} value={pane.id}>
                {pane.title}
              </option>
            ))}
          </select>
        </label>
        <label className="stage-ref-opacity" data-disabled={!attachment || undefined}>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={opacity}
            disabled={!attachment}
            onChange={event => attachment && onAttach({ ...attachment, opacity: Number(event.target.value) })}
            aria-label="洋葱皮透明度"
          />
          <span className="mono">{opacity}%</span>
        </label>
      </footer>
    </section>
  );
}

/** Onion-skin layer rendered above a pane's iframe. Pointer events pass through to the page. */
export function OnionSkin({ url, opacity }: { url: string; opacity: number }) {
  return <img className="stage-onion" src={url} alt="" draggable={false} style={{ opacity: opacity / 100 }} />;
}
