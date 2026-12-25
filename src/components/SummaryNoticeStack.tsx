import { AlertCircle, AlertTriangle, ArrowUpRight, CheckCircle2, X } from "lucide-react";
import type { SummaryNoticeItem } from "@/components/folioUiBus";

export interface SummaryNoticeStackProps {
  notices: SummaryNoticeItem[];
  onOpen: (notice: SummaryNoticeItem) => void;
  onDismiss: (id: string) => void;
  onPause?: (id: string) => void;
  onResume?: (id: string) => void;
}

export function SummaryNoticeStack({
  notices,
  onOpen,
  onDismiss,
  onPause,
  onResume,
}: SummaryNoticeStackProps) {
  if (notices.length === 0) return null;

  return (
    <div
      className="summary-notice-stack"
      aria-label="总结任务提醒"
    >
      {notices.map((notice) => {
        const isAlert = notice.tone === "failed" || notice.tone === "partial";
        const Icon =
          notice.tone === "completed"
            ? CheckCircle2
            : notice.tone === "partial"
              ? AlertTriangle
              : AlertCircle;

        return (
          <div
            key={notice.id}
            className={`summary-notice-card tone-${notice.tone}`}
            role={isAlert ? "alert" : "status"}
            aria-live={isAlert ? "assertive" : "polite"}
            onMouseEnter={!notice.persistent ? () => onPause?.(notice.id) : undefined}
            onMouseLeave={!notice.persistent ? () => onResume?.(notice.id) : undefined}
            onFocus={!notice.persistent ? () => onPause?.(notice.id) : undefined}
            onBlur={!notice.persistent ? () => onResume?.(notice.id) : undefined}
          >
            <div className="summary-notice-head">
              <div className="summary-notice-title-wrap">
                <span className="summary-notice-icon" aria-hidden="true">
                  <Icon size={13.5} strokeWidth={2.1} />
                </span>
                <span className="summary-notice-title">{notice.title}</span>
                <span className="summary-notice-scope">{notice.scopeLabel}</span>
              </div>
              <button
                type="button"
                className="summary-notice-close"
                aria-label="关闭提醒"
                title="关闭提醒"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismiss(notice.id);
                }}
              >
                <X size={12.5} strokeWidth={2} />
              </button>
            </div>

            <div className="summary-notice-body">
              <div className="summary-notice-book folio-truncate" title={notice.bookTitle}>
                《{notice.bookTitle || "未命名书籍"}》
              </div>
              {notice.detail && (
                <div className="summary-notice-detail" title={notice.detail}>
                  {notice.detail}
                </div>
              )}
            </div>

            <div className="summary-notice-foot">
              <span className="summary-notice-hint">
                {notice.persistent ? "需手动处理或关闭" : "点击直接跳转"}
              </span>
              <button
                type="button"
                className="summary-notice-action"
                onClick={() => onOpen(notice)}
              >
                <span>{notice.actionLabel}</span>
                <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
