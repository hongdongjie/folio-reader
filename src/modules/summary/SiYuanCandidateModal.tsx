import { FilePlus2, FileText, X } from "lucide-react";
import type { SummaryItem } from "@/contracts/domain";
import type { SendSiYuanCardResult } from "@/contracts/ipc";

export interface SiYuanCandidateModalProps {
  item: SummaryItem;
  topic: string;
  candidates: NonNullable<SendSiYuanCardResult["candidates"]>;
  busy: boolean;
  onSelectDoc: (docId: string) => void;
  onForceCreateNew: () => void;
  onClose: () => void;
}

export function SiYuanCandidateModal({
  item,
  topic,
  candidates,
  busy,
  onSelectDoc,
  onForceCreateNew,
  onClose,
}: SiYuanCandidateModalProps) {
  return (
    <div className="modal-mask" onClick={onClose}>
      <div
        style={{
          width: 440,
          maxWidth: "100%",
          borderRadius: 12,
          background: "var(--savor-canvas)",
          border: "1px solid var(--savor-border-strong)",
          boxShadow: "var(--folio-shadow-md)",
          padding: "16px 18px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontSize: 13.5, fontWeight: 650 }}>选择思源笔记目标文档</div>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div style={{ fontSize: 12, color: "var(--savor-ink-2)", lineHeight: 1.55 }}>
          主题「{topic || item.topicLabel}」命中多个同名思源文档，请选择要追加的文档，或新建一篇独立文档：
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflowY: "auto" }}>
          {candidates.map((cand) => (
            <button
              key={cand.id}
              type="button"
              disabled={busy}
              onClick={() => onSelectDoc(cand.id)}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "9px 11px",
                borderRadius: 8,
                border: "1px solid var(--savor-border)",
                background: "var(--savor-surface-low)",
                color: "var(--savor-ink)",
                textAlign: "left",
                cursor: busy ? "wait" : "pointer",
              }}
            >
              <FileText size={14} style={{ marginTop: 2, color: "var(--savor-primary)", flexShrink: 0 }} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="folio-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {cand.title}
                </div>
                <div
                  className="folio-truncate"
                  style={{ fontSize: 11, color: "var(--savor-ink-3)", marginTop: 2 }}
                >
                  {cand.notebookName} · {cand.hpath}
                </div>
              </div>
            </button>
          ))}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, paddingTop: 4 }}>
          <button type="button" className="btn-tonal surface" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-filled"
            disabled={busy}
            onClick={onForceCreateNew}
          >
            <FilePlus2 size={13} /> 新建独立文档
          </button>
        </div>
      </div>
    </div>
  );
}
