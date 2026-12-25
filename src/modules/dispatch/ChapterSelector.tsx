import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  LayoutGrid,
  ListTree,
  Minus,
  RefreshCw,
  Undo2,
} from "lucide-react";
import type { Chapter } from "@/contracts/domain";
import {
  applyRangeSelection,
  applySelectionToIds,
  areIdListsEqual,
  buildChapterTree,
  buildDefaultCollapsedIds,
  getDefaultUnsummarizedChapterIds,
  getNodeSelectionStats,
  getVisibleTreeNodes,
  invertSelection,
  normalizeSelectionOrder,
  pushSelectionHistory,
  resolveRowActionIds,
  summarizeSelection,
  type ChapterCheckState,
  type ChapterTreeNode,
  type ChapterViewMode,
} from "./chapterSelection";

interface ChapterSelectorProps {
  bookId: string;
  chapters: Chapter[];
  selectedChapterIds: string[];
  loading: boolean;
  reindexing?: boolean;
  canReindex?: boolean;
  onChangeSelection: (nextIds: string[]) => void;
  onSelectAllUnsummarized: () => void;
  onReindexChapters?: () => void;
}

interface AnchorState {
  id: string;
  checked: boolean;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  startId: string;
  shiftKey: boolean;
  altKey: boolean;
  targetChecked: boolean;
  baseIds: string[];
  baseSelected: Set<string>;
  dragging: boolean;
  lastTargetId: string;
  latestSelectedIds: string[];
}

const DRAG_VERTICAL_THRESHOLD_PX = 18;
const EDGE_SCROLL_ZONE_PX = 36;
const MAX_INDENT_LEVEL = 5;

function formatBlocks(count: number): string {
  return `${count.toLocaleString("zh-CN")} 句`;
}

function getSubtreeSummaryLabel(
  node: ChapterTreeNode,
  nodeMap: Map<string, ChapterTreeNode>,
  viewMode: ChapterViewMode,
): { text: string; tone: "ok" | "partial" | "muted" } {
  if (viewMode === "flat" || !node.hasChildren) {
    return node.chapter.summarized
      ? { text: "已总结", tone: "ok" }
      : { text: "未总结", tone: "muted" };
  }

  let summarizedCount = 0;
  for (const id of node.subtreeIds) {
    if (nodeMap.get(id)?.chapter.summarized) {
      summarizedCount += 1;
    }
  }
  const total = node.subtreeIds.length;
  if (summarizedCount === 0) {
    return { text: "未总结", tone: "muted" };
  }
  if (summarizedCount === total) {
    return { text: "已总结", tone: "ok" };
  }
  return { text: `已总结 ${summarizedCount}/${total}`, tone: "partial" };
}

interface ChapterRowProps {
  node: ChapterTreeNode;
  viewMode: ChapterViewMode;
  checkState: ChapterCheckState;
  branchSelectedCount: number;
  branchTotalCount: number;
  isCollapsed: boolean;
  summaryText: string;
  summaryTone: "ok" | "partial" | "muted";
  onPointerDownRow: (e: ReactPointerEvent<HTMLDivElement>, chapterId: string) => void;
  onToggleExpand: (chapterId: string) => void;
  onKeyDownRow: (e: ReactKeyboardEvent<HTMLDivElement>, chapterId: string) => void;
}

const ChapterRow = memo(function ChapterRow({
  node,
  viewMode,
  checkState,
  branchSelectedCount,
  branchTotalCount,
  isCollapsed,
  summaryText,
  summaryTone,
  onPointerDownRow,
  onToggleExpand,
  onKeyDownRow,
}: ChapterRowProps) {
  const { chapter, level, hasChildren, subtreeBlockCount } = node;
  const isTree = viewMode === "tree";
  const visualLevel = isTree ? Math.min(level, MAX_INDENT_LEVEL) : 0;
  const displayBlocks = isTree && hasChildren ? subtreeBlockCount : chapter.blockCount;
  const ariaChecked =
    checkState === "indeterminate" ? "mixed" : checkState === "checked" ? "true" : "false";

  return (
    <div
      role={isTree ? "treeitem" : "option"}
      aria-selected={checkState === "checked"}
      aria-checked={ariaChecked}
      aria-expanded={isTree && hasChildren ? !isCollapsed : undefined}
      aria-level={isTree ? level + 1 : undefined}
      tabIndex={0}
      data-chapter-id={chapter.id}
      className={[
        "chap-opt",
        isTree ? "is-tree" : "is-flat",
        checkState === "checked" ? "checked" : "",
        checkState === "indeterminate" ? "partial" : "",
        isTree && hasChildren && level === 0 ? "is-root-group" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={isTree ? { paddingLeft: 8 + visualLevel * 18 } : undefined}
      onPointerDown={(e) => onPointerDownRow(e, chapter.id)}
      onKeyDown={(e) => onKeyDownRow(e, chapter.id)}
    >
      <div className="chap-opt-main">
        {isTree && (
          hasChildren ? (
            <button
              type="button"
              className={`chap-chevron ${isCollapsed ? "" : "expanded"}`}
              aria-label={isCollapsed ? `展开 ${chapter.title}` : `折叠 ${chapter.title}`}
              title={isCollapsed ? "展开子章节" : "折叠子章节"}
              tabIndex={-1}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpand(chapter.id);
              }}
            >
              <ChevronRight size={13} />
            </button>
          ) : (
            <span className="chap-chevron-spacer" aria-hidden="true" />
          )
        )}

        <span className={`chap-checkbox ${checkState}`} aria-hidden="true">
          {checkState === "checked" && <Check size={10.5} strokeWidth={2.75} />}
          {checkState === "indeterminate" && <Minus size={10.5} strokeWidth={2.75} />}
        </span>

        <span
          className={`chap-title folio-truncate ${isTree && hasChildren ? "is-branch" : ""}`}
          title={chapter.title}
        >
          {chapter.title}
        </span>
      </div>

      <div className="chap-opt-meta folio-tabular">
        {isTree && hasChildren && (
          <span
            className={`chap-branch-count ${branchSelectedCount > 0 ? "has-selection" : ""}`}
            title={`该分支已选 ${branchSelectedCount}/${branchTotalCount} 节`}
          >
            {branchSelectedCount}/{branchTotalCount}
          </span>
        )}
        {displayBlocks > 0 && (
          <span className="chap-blocks" title={`约 ${displayBlocks} 句原文`}>
            {formatBlocks(displayBlocks)}
          </span>
        )}
        <span className={`chap-status ${summaryTone}`}>{summaryText}</span>
      </div>
    </div>
  );
});

export function ChapterSelector({
  bookId,
  chapters,
  selectedChapterIds,
  loading,
  reindexing = false,
  canReindex = true,
  onChangeSelection,
  onSelectAllUnsummarized,
  onReindexChapters,
}: ChapterSelectorProps) {
  const tree = useMemo(() => buildChapterTree(chapters), [chapters]);
  const chaptersSignature = useMemo(
    () => `${bookId}::${chapters.map((c) => c.id).join("\n")}`,
    [bookId, chapters],
  );

  const [viewMode, setViewMode] = useState<ChapterViewMode>(() =>
    tree.hasHierarchy ? "tree" : "flat",
  );
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() =>
    buildDefaultCollapsedIds(tree),
  );
  const [undoStack, setUndoStack] = useState<string[][]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const prevSignatureRef = useRef<string>(chaptersSignature);
  const lastAnchorRef = useRef<AnchorState | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const rafRef = useRef<number | null>(null);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);

  // Reset tree view state & undo stack only when switching books or chapter structure changes.
  useEffect(() => {
    if (prevSignatureRef.current === chaptersSignature) {
      return;
    }
    prevSignatureRef.current = chaptersSignature;
    setViewMode(tree.hasHierarchy ? "tree" : "flat");
    setCollapsedIds(buildDefaultCollapsedIds(tree));
    setUndoStack([]);
    lastAnchorRef.current = null;
  }, [chaptersSignature, tree]);

  const effectiveViewMode: ChapterViewMode = tree.hasHierarchy ? viewMode : "flat";

  const selectedSet = useMemo(() => new Set(selectedChapterIds), [selectedChapterIds]);
  const summary = useMemo(
    () => summarizeSelection(selectedSet, chapters),
    [selectedSet, chapters],
  );
  const visibleNodes = useMemo(
    () => getVisibleTreeNodes(tree, collapsedIds, effectiveViewMode),
    [tree, collapsedIds, effectiveViewMode],
  );

  // Keep refs of latest reactive values for window-level pointer handlers & auto-scroll loop.
  const latestRef = useRef({
    chapters,
    tree,
    visibleNodes,
    collapsedIds,
    effectiveViewMode,
    selectedChapterIds,
    selectedSet,
    onChangeSelection,
  });
  latestRef.current = {
    chapters,
    tree,
    visibleNodes,
    collapsedIds,
    effectiveViewMode,
    selectedChapterIds,
    selectedSet,
    onChangeSelection,
  };

  const commitSelection = useCallback(
    (nextIds: string[], recordHistory = true) => {
      const { chapters: ordered, selectedChapterIds: current, onChangeSelection: emit } =
        latestRef.current;
      const normalized = normalizeSelectionOrder(nextIds, ordered);
      if (areIdListsEqual(current, normalized)) {
        return false;
      }
      if (recordHistory) {
        setUndoStack((prev) => pushSelectionHistory(prev, current));
      }
      emit(normalized);
      return true;
    },
    [],
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const target = prev[prev.length - 1];
      const normalized = normalizeSelectionOrder(target, latestRef.current.chapters);
      latestRef.current.onChangeSelection(normalized);
      return prev.slice(0, -1);
    });
  }, []);

  // Global Ctrl+Z / Cmd+Z shortcut to undo recent selection changes when not editing an input.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "z") return;
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          (active as HTMLElement).isContentEditable)
      ) {
        return;
      }
      if (undoStack.length === 0) return;
      e.preventDefault();
      handleUndo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleUndo, undoStack.length]);

  const findChapterIdAtPoint = useCallback((clientX: number, clientY: number): string | null => {
    const container = scrollContainerRef.current;
    if (!container) return null;
    const rect = container.getBoundingClientRect();
    const clampedX = Math.max(rect.left + 8, Math.min(rect.right - 8, clientX));
    const clampedY = Math.max(rect.top + 4, Math.min(rect.bottom - 4, clientY));
    const el = document.elementFromPoint(clampedX, clampedY) as HTMLElement | null;
    const row = el?.closest<HTMLElement>("[data-chapter-id]");
    if (!row || !container.contains(row)) return null;
    return row.dataset.chapterId ?? null;
  }, []);

  const applyDragToTarget = useCallback((session: DragSession, targetId: string) => {
    const {
      visibleNodes: nodes,
      chapters: ordered,
      effectiveViewMode: mode,
      collapsedIds: collapsed,
      onChangeSelection: emit,
    } = latestRef.current;

    const nextIds = applyRangeSelection({
      visibleNodes: nodes,
      anchorId: session.startId,
      targetId,
      targetChecked: session.targetChecked,
      baseSelected: session.baseSelected,
      orderedChapters: ordered,
      viewMode: mode,
      collapsedIds: collapsed,
    });

    session.lastTargetId = targetId;
    if (!areIdListsEqual(session.latestSelectedIds, nextIds)) {
      session.latestSelectedIds = nextIds;
      emit(nextIds);
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const startAutoScrollLoop = useCallback(() => {
    if (rafRef.current !== null) return;

    const tick = () => {
      const session = dragRef.current;
      const container = scrollContainerRef.current;
      if (!session || !session.dragging || !container) {
        rafRef.current = null;
        return;
      }

      const rect = container.getBoundingClientRect();
      let delta = 0;

      if (session.clientY < rect.top + EDGE_SCROLL_ZONE_PX && container.scrollTop > 0) {
        const ratio = Math.min(1, (rect.top + EDGE_SCROLL_ZONE_PX - session.clientY) / EDGE_SCROLL_ZONE_PX);
        delta = -Math.round(3 + ratio * 11);
      } else if (
        session.clientY > rect.bottom - EDGE_SCROLL_ZONE_PX &&
        container.scrollTop + container.clientHeight < container.scrollHeight
      ) {
        const ratio = Math.min(1, (session.clientY - (rect.bottom - EDGE_SCROLL_ZONE_PX)) / EDGE_SCROLL_ZONE_PX);
        delta = Math.round(3 + ratio * 11);
      }

      if (delta !== 0) {
        const prevTop = container.scrollTop;
        container.scrollTop += delta;
        if (container.scrollTop !== prevTop) {
          const hoverId = findChapterIdAtPoint(session.clientX, session.clientY);
          if (hoverId) {
            applyDragToTarget(session, hoverId);
          }
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [applyDragToTarget, findChapterIdAtPoint]);

  const finishDragSession = useCallback(
    (cancelled = false) => {
      const session = dragRef.current;
      if (!session) return;
      dragRef.current = null;
      stopAutoScroll();
      setIsDragging(false);

      const {
        chapters: ordered,
        tree: currentTree,
        visibleNodes: nodes,
        collapsedIds: collapsed,
        effectiveViewMode: mode,
        selectedSet: curSet,
      } = latestRef.current;

      if (session.dragging) {
        if (cancelled) {
          latestRef.current.onChangeSelection(session.baseIds);
          return;
        }
        if (!areIdListsEqual(session.baseIds, session.latestSelectedIds)) {
          setUndoStack((prev) => pushSelectionHistory(prev, session.baseIds));
        }
        lastAnchorRef.current = {
          id: session.lastTargetId,
          checked: session.targetChecked,
        };
        return;
      }

      if (cancelled) return;

      // Single click (plain click, Shift+click range, or Alt+click single-node).
      const startNode = currentTree.nodeMap.get(session.startId);
      if (!startNode) return;

      const anchor = lastAnchorRef.current;
      const anchorVisible =
        anchor !== null && nodes.some((n) => n.chapter.id === anchor.id);

      if (session.shiftKey && anchor && anchorVisible) {
        const nextIds = applyRangeSelection({
          visibleNodes: nodes,
          anchorId: anchor.id,
          targetId: session.startId,
          targetChecked: anchor.checked,
          baseSelected: curSet,
          orderedChapters: ordered,
          viewMode: mode,
          collapsedIds: collapsed,
        });
        commitSelection(nextIds, true);
        return;
      }

      const actionIds = resolveRowActionIds(startNode, {
        viewMode: mode,
        collapsedIds: collapsed,
        mode: "click",
        altKey: session.altKey,
      });
      const nextIds = applySelectionToIds(curSet, actionIds, session.targetChecked, ordered);
      commitSelection(nextIds, true);
      lastAnchorRef.current = {
        id: session.startId,
        checked: session.targetChecked,
      };
    },
    [commitSelection, stopAutoScroll],
  );

  // Attach window listeners only while a pointer press is active.
  const bindWindowPointerListeners = useCallback(() => {
    cleanupWindowListenersRef.current?.();

    const onPointerMove = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || e.pointerId !== session.pointerId) return;

      session.clientX = e.clientX;
      session.clientY = e.clientY;

      const hoverId = findChapterIdAtPoint(e.clientX, e.clientY);
      if (!session.dragging) {
        const enteredAnotherRow = hoverId !== null && hoverId !== session.startId;
        const verticalDrag = Math.abs(e.clientY - session.startY) >= DRAG_VERTICAL_THRESHOLD_PX;
        if (enteredAnotherRow || verticalDrag) {
          session.dragging = true;
          setIsDragging(true);
          startAutoScrollLoop();
          applyDragToTarget(session, hoverId ?? session.startId);
        }
        return;
      }

      if (hoverId && hoverId !== session.lastTargetId) {
        applyDragToTarget(session, hoverId);
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onWindowBlur);
      if (cleanupWindowListenersRef.current === cleanup) {
        cleanupWindowListenersRef.current = null;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      cleanup();
      finishDragSession(false);
    };

    const onPointerCancel = (e: PointerEvent) => {
      const session = dragRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      cleanup();
      finishDragSession(true);
    };

    const onWindowBlur = () => {
      cleanup();
      finishDragSession(false);
    };

    cleanupWindowListenersRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onWindowBlur);
  }, [applyDragToTarget, findChapterIdAtPoint, finishDragSession, startAutoScrollLoop]);

  useEffect(() => {
    return () => {
      cleanupWindowListenersRef.current?.();
      stopAutoScroll();
      dragRef.current = null;
    };
  }, [stopAutoScroll]);

  const handlePointerDownRow = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, chapterId: string) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".chap-chevron")) return;

      // Prevent browser text selection while allowing click and drag-to-select.
      e.preventDefault();

      const {
        tree: currentTree,
        selectedSet: curSet,
        selectedChapterIds: curIds,
        effectiveViewMode: mode,
        visibleNodes: nodes,
      } = latestRef.current;

      const node = currentTree.nodeMap.get(chapterId);
      if (!node) return;

      const anchor = lastAnchorRef.current;
      const anchorVisible =
        anchor !== null && nodes.some((n) => n.chapter.id === anchor.id);

      let targetChecked: boolean;
      if (e.shiftKey && anchor && anchorVisible) {
        targetChecked = anchor.checked;
      } else if (e.altKey || mode === "flat") {
        targetChecked = !curSet.has(chapterId);
      } else {
        targetChecked = getNodeSelectionStats(node, curSet, mode).state !== "checked";
      }

      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        clientX: e.clientX,
        clientY: e.clientY,
        startId: chapterId,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        targetChecked,
        baseIds: [...curIds],
        baseSelected: new Set(curSet),
        dragging: false,
        lastTargetId: chapterId,
        latestSelectedIds: [...curIds],
      };

      bindWindowPointerListeners();
    },
    [bindWindowPointerListeners],
  );

  const handleToggleExpand = useCallback((chapterId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(chapterId)) {
        next.delete(chapterId);
      } else {
        next.add(chapterId);
      }
      return next;
    });
  }, []);

  const focusRowById = useCallback((chapterId: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(chapterId)
        : chapterId.replace(/["\\]/g, "\\$&");
    const el = container.querySelector<HTMLElement>(`[data-chapter-id="${escaped}"]`);
    el?.focus();
  }, []);

  const handleKeyDownRow = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, chapterId: string) => {
      const {
        visibleNodes: nodes,
        collapsedIds: collapsed,
        effectiveViewMode: mode,
        selectedSet: curSet,
        chapters: ordered,
      } = latestRef.current;

      const idx = nodes.findIndex((n) => n.chapter.id === chapterId);
      if (idx < 0) return;
      const node = nodes[idx];

      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        const anchor = lastAnchorRef.current;
        const anchorVisible =
          anchor !== null && nodes.some((n) => n.chapter.id === anchor.id);

        if (e.shiftKey && anchor && anchorVisible) {
          const nextIds = applyRangeSelection({
            visibleNodes: nodes,
            anchorId: anchor.id,
            targetId: chapterId,
            targetChecked: anchor.checked,
            baseSelected: curSet,
            orderedChapters: ordered,
            viewMode: mode,
            collapsedIds: collapsed,
          });
          commitSelection(nextIds, true);
          return;
        }

        const targetChecked =
          e.altKey || mode === "flat"
            ? !curSet.has(chapterId)
            : getNodeSelectionStats(node, curSet, mode).state !== "checked";
        const actionIds = resolveRowActionIds(node, {
          viewMode: mode,
          collapsedIds: collapsed,
          mode: "click",
          altKey: e.altKey,
        });
        const nextIds = applySelectionToIds(curSet, actionIds, targetChecked, ordered);
        commitSelection(nextIds, true);
        lastAnchorRef.current = { id: chapterId, checked: targetChecked };
        return;
      }

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const nextIdx = e.key === "ArrowDown" ? idx + 1 : idx - 1;
        if (nextIdx < 0 || nextIdx >= nodes.length) return;
        e.preventDefault();
        const nextNode = nodes[nextIdx];
        focusRowById(nextNode.chapter.id);

        if (e.shiftKey) {
          const anchor = lastAnchorRef.current ?? {
            id: chapterId,
            checked: !curSet.has(nextNode.chapter.id),
          };
          lastAnchorRef.current = anchor;
          const nextIds = applyRangeSelection({
            visibleNodes: nodes,
            anchorId: anchor.id,
            targetId: nextNode.chapter.id,
            targetChecked: anchor.checked,
            baseSelected: curSet,
            orderedChapters: ordered,
            viewMode: mode,
            collapsedIds: collapsed,
          });
          commitSelection(nextIds, true);
        }
        return;
      }

      if (mode === "tree" && e.key === "ArrowRight") {
        if (!node.hasChildren) return;
        e.preventDefault();
        if (collapsed.has(chapterId)) {
          handleToggleExpand(chapterId);
        } else if (node.childIds.length > 0) {
          focusRowById(node.childIds[0]);
        }
        return;
      }

      if (mode === "tree" && e.key === "ArrowLeft") {
        e.preventDefault();
        if (node.hasChildren && !collapsed.has(chapterId)) {
          handleToggleExpand(chapterId);
        } else if (node.parentId) {
          focusRowById(node.parentId);
        }
      }
    },
    [commitSelection, focusRowById, handleToggleExpand],
  );

  const handleSelectAllUnsummarizedWithUndo = useCallback(() => {
    const unsummarized = getDefaultUnsummarizedChapterIds(chapters, tree);
    if (unsummarized.length > 0 && !areIdListsEqual(selectedChapterIds, unsummarized)) {
      setUndoStack((prev) => pushSelectionHistory(prev, selectedChapterIds));
    }
    onSelectAllUnsummarized();
  }, [chapters, onSelectAllUnsummarized, selectedChapterIds, tree]);

  const handleSelectAll = useCallback(() => {
    commitSelection(
      chapters.map((c) => c.id),
      true,
    );
  }, [chapters, commitSelection]);

  const handleInvert = useCallback(() => {
    commitSelection(invertSelection(selectedSet, chapters), true);
  }, [chapters, commitSelection, selectedSet]);

  const handleClear = useCallback(() => {
    commitSelection([], true);
  }, [commitSelection]);

  const handleToggleCollapseAll = useCallback(() => {
    if (collapsedIds.size > 0) {
      setCollapsedIds(new Set());
      return;
    }
    const defaults = buildDefaultCollapsedIds(tree);
    if (defaults.size > 0) {
      setCollapsedIds(defaults);
      return;
    }
    const allParents = new Set<string>();
    for (const n of tree.nodes) {
      if (n.hasChildren) {
        allParents.add(n.chapter.id);
      }
    }
    setCollapsedIds(allParents);
  }, [collapsedIds.size, tree]);

  const allSelected = chapters.length > 0 && summary.selectedCount === chapters.length;
  const hasAnySelected = summary.selectedCount > 0;
  const showToolbar = !loading && chapters.length > 0 && tree.hasHierarchy;

  return (
    <div className="step-section">
      <div className="step-head">
        <div className="step-title">
          <span className="step-num folio-tabular">1</span>
          <span>选择待总结章节</span>
          <span className="chap-head-stats folio-tabular">
            （已选 {summary.selectedCount}/{summary.totalCount}
            {summary.totalBlocks > 0 ? ` · 约 ${formatBlocks(summary.totalBlocks)}` : ""}）
          </span>
        </div>

        <div className="chap-head-actions">
          <button
            type="button"
            className="btn-tonal"
            disabled={loading || chapters.length === 0}
            onClick={handleSelectAllUnsummarizedWithUndo}
          >
            全选未总结
          </button>
          {!allSelected && (
            <button
              type="button"
              className="btn-tonal"
              disabled={loading || chapters.length === 0}
              onClick={handleSelectAll}
            >
              全选
            </button>
          )}
          <button
            type="button"
            className="btn-tonal"
            disabled={loading || chapters.length === 0}
            onClick={handleInvert}
          >
            反选
          </button>
          {hasAnySelected && (
            <button
              type="button"
              className="btn-tonal"
              disabled={loading}
              onClick={handleClear}
            >
              清空
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div style={{ fontSize: 12, color: "var(--savor-ink-3)", padding: "16px 0" }}>
          正在解析章节索引…
        </div>
      ) : chapters.length === 0 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            fontSize: 12,
            color: "var(--savor-ink-3)",
            padding: "16px 0",
          }}
        >
          <span>暂未检测到章节，请确认 EPUB 文件包含可提取文字或尝试重新解析目录。</span>
          {onReindexChapters && (
            <button
              type="button"
              className="btn-tonal chap-mini-btn"
              disabled={reindexing || !canReindex}
              title="重新读取 EPUB 目录并重建章节索引（不影响已生成总结与阅读进度）"
              onClick={onReindexChapters}
            >
              <RefreshCw size={12} />
              <span>{reindexing ? "解析中…" : "重新解析目录"}</span>
            </button>
          )}
        </div>
      ) : (
        <div className={`chap-picker-shell ${isDragging ? "is-dragging" : ""}`}>
          {showToolbar && (
            <div className="chap-toolbar">
              <div className="chap-toolbar-left">
                {tree.hasHierarchy && (
                  <>
                    <div className="seg-pill" role="group" aria-label="章节显示模式">
                      <button
                        type="button"
                        className={effectiveViewMode === "tree" ? "active" : ""}
                        onClick={() => setViewMode("tree")}
                      >
                        <span className="chap-seg-label">
                          <ListTree size={12} />
                          <span>目录树</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className={effectiveViewMode === "flat" ? "active" : ""}
                        onClick={() => setViewMode("flat")}
                      >
                        <span className="chap-seg-label">
                          <LayoutGrid size={12} />
                          <span>平铺</span>
                        </span>
                      </button>
                    </div>

                    {effectiveViewMode === "tree" && (
                      <button
                        type="button"
                        className="btn-tonal chap-mini-btn"
                        onClick={handleToggleCollapseAll}
                      >
                        {collapsedIds.size > 0 ? (
                          <>
                            <ChevronsUpDown size={12} />
                            <span>全部展开</span>
                          </>
                        ) : (
                          <>
                            <ChevronsDownUp size={12} />
                            <span>折叠子节</span>
                          </>
                        )}
                      </button>
                    )}
                  </>
                )}
              </div>

              <div className="chap-toolbar-right">
                <span className="chap-toolbar-count folio-tabular">
                  当前显示 {visibleNodes.length}/{chapters.length} 项
                </span>
              </div>
            </div>
          )}

          <div
            ref={scrollContainerRef}
            className="chap-scroll-viewport"
            role={effectiveViewMode === "tree" ? "tree" : "listbox"}
            aria-label="书籍章节列表"
            aria-multiselectable="true"
          >
            <div
              className={
                effectiveViewMode === "tree" ? "chap-tree-list" : "chap-checks"
              }
            >
              {visibleNodes.map((node) => {
                const stats = getNodeSelectionStats(node, selectedSet, effectiveViewMode);
                const summaryMeta = getSubtreeSummaryLabel(
                  node,
                  tree.nodeMap,
                  effectiveViewMode,
                );
                return (
                  <ChapterRow
                    key={node.chapter.id}
                    node={node}
                    viewMode={effectiveViewMode}
                    checkState={stats.state}
                    branchSelectedCount={stats.selectedCount}
                    branchTotalCount={stats.totalCount}
                    isCollapsed={collapsedIds.has(node.chapter.id)}
                    summaryText={summaryMeta.text}
                    summaryTone={summaryMeta.tone}
                    onPointerDownRow={handlePointerDownRow}
                    onToggleExpand={handleToggleExpand}
                    onKeyDownRow={handleKeyDownRow}
                  />
                );
              })}
            </div>
          </div>

          <div className="chap-picker-foot">
            <span className="chap-picker-hint">
              按住左键拖扫连续勾选 · Shift+点击连选区间
              {effectiveViewMode === "tree" ? " · Alt+点击单选父节点" : ""}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {onReindexChapters && (
                <button
                  type="button"
                  className="btn-tonal chap-mini-btn"
                  disabled={reindexing || loading || !canReindex}
                  title="重新读取 EPUB 目录并重建章节索引（不影响已生成总结与阅读进度）"
                  onClick={onReindexChapters}
                >
                  <RefreshCw size={12} />
                  <span>{reindexing ? "解析中…" : "重新解析目录"}</span>
                </button>
              )}
              <button
                type="button"
                className="btn-tonal chap-mini-btn"
                disabled={undoStack.length === 0}
                title="撤销上一次选择更改（Ctrl+Z）"
                onClick={handleUndo}
              >
                <Undo2 size={12} />
                <span>撤销</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {summary.summarizedSelectedCount > 0 && (
        <div style={{ fontSize: 11.5, color: "var(--folio-warn)" }}>
          提示：当前勾选包含 {summary.summarizedSelectedCount} 个已总结章节，提交后将按重跑模式重新生成并更新对应章节总结。
        </div>
      )}
    </div>
  );
}
