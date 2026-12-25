import { FilePlus2, FileText, X } from "lucide-react";
import type { MobileSiYuanCandidate } from "@shared/contracts";
import { BACK_PRIORITY, useBackHandler } from "./backStack";

export interface SiYuanCandidateModalProps {
  open: boolean;
  topic: string;
  candidates: MobileSiYuanCandidate[];
  busy: boolean;
  onSelectDoc: (docId: string) => void;
  onForceCreateNew: () => void;
  onClose: () => void;
}

export function SiYuanCandidateModal({
  open,
  topic,
  candidates,
  busy,
  onSelectDoc,
  onForceCreateNew,
  onClose,
}: SiYuanCandidateModalProps) {
  useBackHandler(
    BACK_PRIORITY.MODAL,
    () => {
      if (!busy) onClose();
      return true;
    },
    open,
  );

  if (!open) return null;

  return (
    <div
      className="m-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="m-modal"
        role="dialog"
        aria-modal="true"
        aria-label="选择思源目标文档"
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontSize: 15.5, fontWeight: 650 }}>选择思源笔记目标文档</div>
          <button
            type="button"
            className="m-icon-btn"
            aria-label="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        <div style={{ fontSize: 13, color: "var(--savor-ink-2)", lineHeight: 1.55 }}>
          主题「{topic}」命中多个同名思源文档，请选择要追加的目标文档，或新建一篇独立文档：
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: "42dvh", overflowY: "auto" }}>
          {candidates.map((cand) => (
            <button
              key={cand.id}
              type="button"
              disabled={busy}
              onClick={() => onSelectDoc(cand.id)}
              style={{
                minHeight: 54,
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                padding: "10px 12px",
                borderRadius: 11,
                border: "1px solid var(--savor-border)",
                background: "var(--savor-surface-low)",
                color: "var(--savor-ink)",
                textAlign: "left",
                cursor: busy ? "wait" : "pointer",
              }}
            >
              <FileText
                size={16}
                style={{ marginTop: 2, color: "var(--savor-primary)", flexShrink: 0 }}
              />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="folio-truncate" style={{ fontSize: 14, fontWeight: 600 }}>
                  {cand.title}
                </div>
                <div
                  className="folio-truncate"
                  style={{ fontSize: 12, color: "var(--savor-ink-3)", marginTop: 2 }}
                >
                  {cand.notebookName} · {cand.hpath}
                </div>
              </div>
            </button>
          ))}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
          <button
            type="button"
            className="m-btn-tonal"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="m-btn-filled"
            disabled={busy}
            onClick={onForceCreateNew}
          >
            <FilePlus2 size={15} />
            <span>新建独立文档</span>
          </button>
        </div>
      </div>
    </div>
  );
}
