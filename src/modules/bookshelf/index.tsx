import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  FolderPlus,
  LayoutGrid,
  List,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { Book } from "@/contracts/domain";
import { callIpc, isTauriRuntime } from "@/lib/tauriClient";
import { useAppStore } from "@/stores/appStore";
import { notifyToast, useFolioBus } from "@/components/folioUiBus";
import { PREVIEW_BOOKS } from "@/components/previewData";
import { BookCover, BookRowSwatch } from "./BookCover";
import {
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_LABEL,
  DONE_GROUP_ID,
  DONE_GROUP_LABEL,
  collectActiveGroups,
  collectAllCustomGroups,
  countDefaultBooks,
  countDoneBooks,
  filterShelfBooks,
  getDisplayGroupName,
  isBookDone,
  isDefaultGroupName,
  isDoneGroupName,
  resolveImportGroupName,
  type ShelfFilter,
} from "./shelfFilters";

const SHELF_VIEW_STORAGE_KEY = "folio.shelfListView";

function readShelfListView(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(SHELF_VIEW_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function getBookBadge(book: Book): string {
  if (book.summarizedChapters > 0) {
    const total = Math.max(book.totalChapters, book.summarizedChapters);
    return `${book.summarizedChapters}/${total} 章`;
  }
  if (book.lastView === "epub") {
    return "纯阅读";
  }
  return "待总结";
}

function getProgressPercent(book: Book): number {
  const raw = book.readingProgress <= 1 ? book.readingProgress * 100 : book.readingProgress;
  return Math.max(0, Math.min(100, Math.round(raw || 0)));
}

export interface ShelfGroupBarProps {
  activeGroup: string;
  activeGroups: readonly string[];
  doneCount: number;
  filteredCount: number;
  onSelectGroup: (groupId: string) => void;
}

export function ShelfGroupBar({
  activeGroup,
  activeGroups,
  doneCount,
  filteredCount,
  onSelectGroup,
}: ShelfGroupBarProps) {
  return (
    <div className="shelf-sub">
      <div className="group-pills" role="tablist" aria-label="书籍分组">
        <button
          type="button"
          role="tab"
          aria-selected={activeGroup === DEFAULT_GROUP_ID}
          className={`group-pill ${activeGroup === DEFAULT_GROUP_ID ? "active" : ""}`}
          onClick={() => onSelectGroup(DEFAULT_GROUP_ID)}
        >
          {DEFAULT_GROUP_LABEL}
        </button>
        {activeGroups.map((group) => (
          <button
            key={group}
            type="button"
            role="tab"
            aria-selected={activeGroup === group}
            className={`group-pill ${activeGroup === group ? "active" : ""}`}
            onClick={() => onSelectGroup(group)}
          >
            {group}
          </button>
        ))}
        <span className="group-pills-divider" aria-hidden="true" />
        <button
          type="button"
          role="tab"
          aria-selected={activeGroup === DONE_GROUP_ID}
          className={`group-pill group-pill-done ${activeGroup === DONE_GROUP_ID ? "active" : ""}`}
          onClick={() => onSelectGroup(DONE_GROUP_ID)}
        >
          <CheckCircle2 size={12} strokeWidth={2} aria-hidden="true" />
          <span>{DONE_GROUP_LABEL}</span>
          {doneCount > 0 && <span className="group-pill-count folio-tabular">{doneCount}</span>}
        </button>
      </div>
        <span className="folio-tabular">共 {filteredCount} 本</span>
    </div>
  );
}

export interface BookContextMenuProps {
  book: Book;
  x: number;
  y: number;
  onReadEpub: (book: Book) => void;
  onGenerateSummary: (book: Book) => void;
  onToggleDone: (book: Book) => void;
  onEditGroup: (book: Book) => void;
  onDelete: (book: Book) => void;
}

export function BookContextMenu({
  book,
  x,
  y,
  onReadEpub,
  onGenerateSummary,
  onToggleDone,
  onEditGroup,
  onDelete,
}: BookContextMenuProps) {
  const done = isBookDone(book);
  return (
    <div
      className="context-menu"
      role="menu"
      aria-label={`${book.title} 操作菜单`}
      style={{ left: x, top: y }}
      onClick={(e) => e.stopPropagation()}
    >
      <button type="button" role="menuitem" onClick={() => onReadEpub(book)}>
        <BookOpen size={13} /> 阅读原文
      </button>
      <button type="button" role="menuitem" onClick={() => onGenerateSummary(book)}>
        <Sparkles size={13} /> 生成章节总结
      </button>
      <button type="button" role="menuitem" onClick={() => onToggleDone(book)}>
        {done ? (
          <>
            <RotateCcw size={13} /> 取消完结
          </>
        ) : (
          <>
            <CheckCircle2 size={13} /> 标记为完结
          </>
        )}
      </button>
      <button type="button" role="menuitem" onClick={() => onEditGroup(book)}>
        <FolderPlus size={13} /> 设置分组
      </button>
      <button type="button" role="menuitem" className="danger" onClick={() => onDelete(book)}>
        <Trash2 size={13} /> 删除书籍
      </button>
    </div>
  );
}

export function BookshelfModule() {
  const openBookTab = useAppStore((s) => s.openBookTab);
  const setBookScreen = useAppStore((s) => s.setBookScreen);
  const closeBookTab = useAppStore((s) => s.closeBookTab);
  const openSettings = useAppStore((s) => s.openSettings);
  const libraryVersion = useFolioBus((s) => s.libraryVersion);
  const bumpLibraryVersion = useFolioBus((s) => s.bumpLibraryVersion);

  const [books, setBooks] = useState<Book[]>([]);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [draggingEpub, setDraggingEpub] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ShelfFilter>("all");
  const [activeGroup, setActiveGroup] = useState<string>(DEFAULT_GROUP_ID);
  const [listView, setListView] = useState<boolean>(readShelfListView);

  const [menuState, setMenuState] = useState<{ book: Book; x: number; y: number } | null>(null);
  const [groupDialogBook, setGroupDialogBook] = useState<Book | null>(null);
  const [groupDraft, setGroupDraft] = useState("");
  const [deleteDialogBook, setDeleteDialogBook] = useState<Book | null>(null);

  const loadBooks = useCallback(async () => {
    if (!isTauriRuntime()) {
      setBooks((prev) => (prev.length > 0 ? prev : PREVIEW_BOOKS));
      setLoading(false);
      return;
    }
    try {
      const list = await callIpc("books_list", {});
      setBooks(list);
    } catch (err) {
      notifyToast(`加载书架失败：${String(err)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBooks();
  }, [loadBooks, libraryVersion]);

  const importPaths = useCallback(
    async (paths: string[]) => {
      const supportedPaths = paths.filter((p) => {
        const lower = p.toLowerCase();
        return lower.endsWith(".epub") || lower.endsWith(".md") || lower.endsWith(".markdown");
      });
      if (supportedPaths.length === 0) {
        notifyToast("支持导入 .epub、.md、.markdown 格式文档");
        return;
      }
      setImporting(true);
      let importedCount = 0;
      let lastTitle = "";
      try {
        const targetGroup = resolveImportGroupName(activeGroup);
        for (const filePath of supportedPaths) {
          const book = await callIpc("books_import_file", {
            filePath,
            groupName: targetGroup,
          });
          importedCount++;
          lastTitle = book.title;
        }
        if (importedCount > 0) {
          if (activeGroup === DONE_GROUP_ID) {
            setActiveGroup(DEFAULT_GROUP_ID);
          }
          bumpLibraryVersion();
          notifyToast(
            importedCount === 1
              ? `已导入《${lastTitle}》`
              : `已成功导入 ${importedCount} 本书籍 / 文档`,
          );
        }
      } catch (err) {
        notifyToast(`导入失败：${String(err)}`);
      } finally {
        setImporting(false);
      }
    },
    [activeGroup, bumpLibraryVersion],
  );

  // Tauri v2 webview file drag-and-drop EPUB import
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    let mounted = true;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!mounted) return;
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDraggingEpub(true);
        } else if (payload.type === "leave") {
          setDraggingEpub(false);
        } else if (payload.type === "drop") {
          setDraggingEpub(false);
          if (payload.paths && payload.paths.length > 0) {
            void importPaths(payload.paths);
          }
        }
      })
      .then((fn) => {
        if (mounted) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {
        // ignore if drag-drop listener unavailable
      });

    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [importPaths]);

  // Dismiss book context menu on outside click or Escape
  useEffect(() => {
    if (!menuState) return;
    const onClose = () => setMenuState(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuState(null);
      }
    };
    window.addEventListener("click", onClose);
    window.addEventListener("contextmenu", onClose);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", onClose);
      window.removeEventListener("contextmenu", onClose);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuState]);

  const handleImportClick = async () => {
    if (!isTauriRuntime()) {
      notifyToast("浏览器预览模式 · 在 Folio 桌面端支持选择或直接拖入 EPUB / Markdown 导入");
      return;
    }
    try {
      const selected = await openDialog({
        title: "选择要导入的 EPUB 或 Markdown 文档",
        multiple: true,
        filters: [
          { name: "支持的文档 (EPUB / Markdown)", extensions: ["epub", "md", "markdown"] },
          { name: "EPUB 电子书", extensions: ["epub"] },
          { name: "Markdown 文档", extensions: ["md", "markdown"] },
        ],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      await importPaths(paths);
    } catch (err) {
      notifyToast(`打开文件选择器失败：${String(err)}`);
    }
  };

  const toggleViewMode = () => {
    setListView((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SHELF_VIEW_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const activeGroups = useMemo(() => collectActiveGroups(books), [books]);
  const allCustomGroups = useMemo(() => collectAllCustomGroups(books), [books]);
  const doneCount = useMemo(() => countDoneBooks(books), [books]);
  const defaultBookCount = useMemo(() => countDefaultBooks(books), [books]);
  const activeBookCount = books.length - doneCount;

  useEffect(() => {
    if (
      activeGroup !== DEFAULT_GROUP_ID &&
      activeGroup !== DONE_GROUP_ID &&
      !activeGroups.includes(activeGroup)
    ) {
      setActiveGroup(DEFAULT_GROUP_ID);
    }
  }, [activeGroup, activeGroups]);

  const filteredBooks = useMemo(
    () => filterShelfBooks(books, { filter, activeGroup, query }),
    [books, filter, activeGroup, query],
  );

  const handleOpenBook = (book: Book) => {
    openBookTab(book.id, book.title, book.lastView, book.summarizedChapters > 0);
  };

  const openBookMenu = (book: Book, clientX: number, clientY: number) => {
    const clampedX = Math.min(clientX, window.innerWidth - 176);
    const clampedY = Math.min(clientY, window.innerHeight - 208);
    setMenuState({ book, x: Math.max(8, clampedX), y: Math.max(8, clampedY) });
  };

  const applyBookCompletion = useCallback(
    async (book: Book, nextCompleted: boolean, overrideGroupName?: string) => {
      const legacyDone = isDoneGroupName(book.groupName);
      const nextGroupName =
        overrideGroupName !== undefined
          ? overrideGroupName
          : !nextCompleted && legacyDone
            ? ""
            : undefined;

      if (!isTauriRuntime()) {
        setBooks((prev) =>
          prev.map((b) =>
            b.id === book.id
              ? {
                  ...b,
                  completed: nextCompleted,
                  groupName: nextGroupName !== undefined ? nextGroupName : b.groupName,
                }
              : b,
          ),
        );
        return true;
      }

      try {
        await callIpc("books_update_meta", {
          bookId: book.id,
          completed: nextCompleted,
          ...(nextGroupName !== undefined ? { groupName: nextGroupName } : {}),
        });
        bumpLibraryVersion();
        return true;
      } catch (err) {
        notifyToast(`更新完结状态失败：${String(err)}`);
        return false;
      }
    },
    [bumpLibraryVersion],
  );

  const handleToggleDone = async (book: Book) => {
    const wasDone = isBookDone(book);
    const nextCompleted = !wasDone;
    const prevCompleted = Boolean(book.completed);
    const prevGroupName = book.groupName;

    const ok = await applyBookCompletion(book, nextCompleted);
    if (!ok) return;

    if (nextCompleted) {
      notifyToast(`已将《${book.title}》标记为完结，移入「${DONE_GROUP_LABEL}」分组`, {
        action: {
          label: "撤销",
          onClick: async () => {
            const undone = await applyBookCompletion(book, prevCompleted, prevGroupName);
            if (undone) notifyToast(`已撤销，《${book.title}》已移回书架`);
          },
        },
      });
    } else {
      const restoredGroup = getDisplayGroupName(book);
      const destText = restoredGroup ? `「${restoredGroup}」分组` : `「${DEFAULT_GROUP_LABEL}」分组`;
      notifyToast(`已取消完结，《${book.title}》已移回${destText}`, {
        action: {
          label: "撤销",
          onClick: async () => {
            const redone = await applyBookCompletion(book, true, prevGroupName);
            if (redone) notifyToast(`已重新将《${book.title}》标记为完结`);
          },
        },
      });
    }
  };

  const handleSaveGroup = async (nextGroup: string) => {
    if (!groupDialogBook) return;
    const target = groupDialogBook;
    const trimmed = nextGroup.trim();

    if (isDoneGroupName(trimmed)) {
      const ok = await applyBookCompletion(target, true);
      if (ok) {
        setGroupDialogBook(null);
        notifyToast(`已将《${target.title}》标记为完结，移入「${DONE_GROUP_LABEL}」分组`);
      }
      return;
    }

    const normalized = isDefaultGroupName(trimmed) ? "" : trimmed;
    const wasDone = isBookDone(target);
    if (!isTauriRuntime()) {
      setBooks((prev) =>
        prev.map((b) =>
          b.id === target.id
            ? { ...b, groupName: normalized, ...(wasDone ? { completed: false } : {}) }
            : b,
        ),
      );
      setGroupDialogBook(null);
      notifyToast(
        wasDone
          ? normalized
            ? `已移出「${DONE_GROUP_LABEL}」并分组至「${normalized}」`
            : `已移出「${DONE_GROUP_LABEL}」并移回「${DEFAULT_GROUP_LABEL}」分组`
          : normalized
            ? `已分组至「${normalized}」`
            : `已移回「${DEFAULT_GROUP_LABEL}」分组`,
      );
      return;
    }
    try {
      await callIpc("books_update_meta", {
        bookId: target.id,
        groupName: normalized,
        ...(wasDone ? { completed: false } : {}),
      });
      setGroupDialogBook(null);
      bumpLibraryVersion();
      notifyToast(
        wasDone
          ? normalized
            ? `已移出「${DONE_GROUP_LABEL}」并分组至「${normalized}」`
            : `已移出「${DONE_GROUP_LABEL}」并移回「${DEFAULT_GROUP_LABEL}」分组`
          : normalized
            ? `已分组至「${normalized}」`
            : `已移回「${DEFAULT_GROUP_LABEL}」分组`,
      );
    } catch (err) {
      notifyToast(`更新分组失败：${String(err)}`);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteDialogBook) return;
    const target = deleteDialogBook;
    if (!isTauriRuntime()) {
      setBooks((prev) => prev.filter((b) => b.id !== target.id));
      closeBookTab(target.id);
      setDeleteDialogBook(null);
      notifyToast(`已移除《${target.title}》`);
      return;
    }
    try {
      await callIpc("books_delete", { bookId: target.id });
      closeBookTab(target.id);
      setDeleteDialogBook(null);
      bumpLibraryVersion();
      notifyToast(`已删除《${target.title}》`);
    } catch (err) {
      notifyToast(`删除失败：${String(err)}`);
    }
  };

  return (
    <section className="doc-pane" aria-label="书架">
      {/* Top Toolbar */}
      <div className="shelf-header">
        <div className="search-box">
          <Search size={13} strokeWidth={2} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索书名、作者…"
            aria-label="搜索书名或作者"
          />
        </div>

        <div className="seg-pill" role="radiogroup" aria-label="状态筛选">
          <button
            type="button"
            className={filter === "all" ? "active" : ""}
            onClick={() => setFilter("all")}
          >
            全部
          </button>
          <button
            type="button"
            className={filter === "summarized" ? "active" : ""}
            onClick={() => setFilter("summarized")}
          >
            已总结
          </button>
          <button
            type="button"
            className={filter === "reading" ? "active" : ""}
            onClick={() => setFilter("reading")}
          >
            纯阅读
          </button>
        </div>

        <button
          type="button"
          className={`icon-btn ${listView ? "active" : ""}`}
          title={listView ? "切换为封面网格" : "切换为紧凑列表"}
          aria-label={listView ? "切换为封面网格" : "切换为紧凑列表"}
          onClick={toggleViewMode}
        >
          {listView ? <LayoutGrid size={15} strokeWidth={1.8} /> : <List size={15} strokeWidth={1.8} />}
        </button>

        <button
          type="button"
          className="btn-filled"
          disabled={importing}
          onClick={handleImportClick}
        >
          <Plus size={14} strokeWidth={2.2} />
          <span>{importing ? "导入中…" : "导入书籍 / MD"}</span>
        </button>
      </div>

      {/* Group Bar: always shown once the library has books so 默认 & done stay accessible */}
      {books.length > 0 && (
        <ShelfGroupBar
          activeGroup={activeGroup}
          activeGroups={activeGroups}
          doneCount={doneCount}
          filteredCount={filteredBooks.length}
          onSelectGroup={setActiveGroup}
        />
      )}

      {/* Main Bookshelf Area */}
      <div className="shelf-body">
        {loading ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--savor-ink-3)",
              fontSize: 12.5,
            }}
          >
            正在加载书架…
          </div>
        ) : books.length === 0 ? (
          <div
            style={{
              height: "100%",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              color: "var(--savor-ink-2)",
              textAlign: "center",
              padding: "24px",
            }}
          >
            <BookOpen size={28} strokeWidth={1.5} style={{ color: "var(--savor-ink-3)" }} />
            <div className="folio-heading" style={{ fontSize: 15, fontWeight: 600, color: "var(--savor-ink)" }}>
              书架还是空的
            </div>
            <div style={{ fontSize: 12.5, color: "var(--savor-ink-3)", maxWidth: 360, lineHeight: 1.6 }}>
              直接将 EPUB 或 Markdown（.md）文件拖入窗口，或点击右上角导入；也可以从旧版 Koodo AI Reader 一键只读迁移。
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              <button type="button" className="btn-filled" onClick={handleImportClick}>
                <Plus size={14} /> 导入书籍 / MD
              </button>
              <button
                type="button"
                className="btn-tonal surface"
                onClick={() => openSettings("migrate")}
              >
                旧库只读迁移
              </button>
            </div>
          </div>
        ) : filteredBooks.length === 0 ? (
          <div
            style={{
              padding: "48px 16px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 10,
              textAlign: "center",
              color: "var(--savor-ink-3)",
              fontSize: 12.5,
            }}
          >
            {activeGroup === DONE_GROUP_ID && doneCount === 0 ? (
              <span>暂无已完结的书籍，可在书籍菜单中将其标记为完结</span>
            ) : activeGroup === DEFAULT_GROUP_ID && activeBookCount === 0 && doneCount > 0 ? (
              <>
                <span>当前书架中的书籍均已完结，可在「{DONE_GROUP_LABEL}」分组查看</span>
                <button
                  type="button"
                  className="btn-tonal surface"
                  onClick={() => setActiveGroup(DONE_GROUP_ID)}
                >
                  查看 {DONE_GROUP_LABEL} 分组
                </button>
              </>
            ) : activeGroup === DEFAULT_GROUP_ID &&
              defaultBookCount === 0 &&
              activeGroups.length > 0 &&
              filter === "all" &&
              !query.trim() ? (
              <>
                <span>「{DEFAULT_GROUP_LABEL}」分组暂无书籍，其余书籍已归入其他分组</span>
                <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 6 }}>
                  {activeGroups.map((g) => (
                    <button
                      key={g}
                      type="button"
                      className="btn-tonal surface"
                      onClick={() => setActiveGroup(g)}
                    >
                      查看「{g}」
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <span>没有符合当前筛选条件的书籍</span>
            )}
          </div>
        ) : !listView ? (
          <div className="book-grid">
            {filteredBooks.map((book) => {
              const prog = getProgressPercent(book);
              const badge = getBookBadge(book);
              const done = isBookDone(book);
              return (
                <div
                  key={book.id}
                  className={`book-card ${done ? "is-done" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleOpenBook(book)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleOpenBook(book);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openBookMenu(book, e.clientX, e.clientY);
                  }}
                >
                  <button
                    type="button"
                    className="book-card-menu-btn"
                    aria-label={`${book.title} 更多操作`}
                    aria-expanded={menuState?.book.id === book.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openBookMenu(book, rect.left, rect.bottom + 4);
                    }}
                  >
                    <MoreHorizontal size={13} />
                  </button>
                  <BookCover book={book} />
                  <div className="book-meta-title folio-truncate" title={book.title}>
                    {book.title}
                  </div>
                  <div className="prog-track">
                    <div className="prog-fill" style={{ width: `${prog}%` }} />
                  </div>
                  <div className="book-meta-sub">
                    <span className="folio-truncate">{badge}</span>
                    {done ? (
                      <span className="book-done-tag" title={`阅读进度 ${prog}%`}>
                        已完结
                      </span>
                    ) : (
                      <span className="folio-tabular">{prog}%</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="book-list">
            {filteredBooks.map((book) => {
              const prog = getProgressPercent(book);
              const badge = getBookBadge(book);
              const done = isBookDone(book);
              const displayGroup = getDisplayGroupName(book);
              return (
                <div
                  key={book.id}
                  className={`book-row ${done ? "is-done" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => handleOpenBook(book)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleOpenBook(book);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openBookMenu(book, e.clientX, e.clientY);
                  }}
                >
                  <BookRowSwatch book={book} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      className="book-meta-title folio-truncate"
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <span className="folio-truncate">{book.title}</span>
                      {book.sourceFormat === "markdown" && (
                        <span className="book-format-pill" title="Markdown 文档">
                          MD
                        </span>
                      )}
                    </div>
                    <div
                      className="folio-truncate"
                      style={{ fontSize: 10.5, color: "var(--savor-ink-3)", marginTop: 1 }}
                    >
                      {book.author || "未知作者"}
                      {displayGroup ? ` · ${displayGroup}` : ""}
                    </div>
                  </div>
                  {done && <span className="progress-pill done">已完结</span>}
                  <span className="progress-pill folio-tabular">{badge}</span>
                  <span
                    className="folio-tabular"
                    style={{ fontSize: 11.5, color: "var(--savor-ink-2)", width: 34, textAlign: "right" }}
                  >
                    {prog}%
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`${book.title} 更多操作`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openBookMenu(book, rect.left - 110, rect.bottom + 4);
                    }}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Drag-and-Drop Overlay */}
      {draggingEpub && (
        <div className="drop-overlay">
          <Upload size={26} strokeWidth={1.8} />
          <div style={{ fontSize: 14, fontWeight: 600 }}>松开鼠标即可导入 EPUB 或 Markdown 文档</div>
        </div>
      )}

      {/* Subtle Context Action Menu */}
      {menuState && (
        <BookContextMenu
          book={menuState.book}
          x={menuState.x}
          y={menuState.y}
          onReadEpub={(b) => {
            setMenuState(null);
            openBookTab(b.id, b.title, "epub", b.summarizedChapters > 0);
            setBookScreen(b.id, "epub");
          }}
          onGenerateSummary={(b) => {
            setMenuState(null);
            openBookTab(b.id, b.title, "auto", false);
            setBookScreen(b.id, "dispatch");
          }}
          onToggleDone={(b) => {
            setMenuState(null);
            void handleToggleDone(b);
          }}
          onEditGroup={(b) => {
            setMenuState(null);
            setGroupDraft(getDisplayGroupName(b));
            setGroupDialogBook(b);
          }}
          onDelete={(b) => {
            setMenuState(null);
            setDeleteDialogBook(b);
          }}
        />
      )}

      {/* Group Editor Modal */}
      {groupDialogBook && (
        <div className="modal-mask" onClick={() => setGroupDialogBook(null)}>
          <div
            style={{
              width: 360,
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
            <div style={{ fontSize: 13.5, fontWeight: 650 }}>
              设置分组 · 《{groupDialogBook.title}》
            </div>
            {isBookDone(groupDialogBook) && (
              <div style={{ fontSize: 11.5, color: "var(--savor-ink-3)", lineHeight: 1.5 }}>
                该书当前位于「{DONE_GROUP_LABEL}」分组，保存新分组后将自动取消完结并移出「{DONE_GROUP_LABEL}」。
              </div>
            )}
            <input
              autoFocus
              type="text"
              className="savor-input"
              value={groupDraft}
              onChange={(e) => setGroupDraft(e.target.value)}
              placeholder="输入分组名（如 精读、小说），留空则归入默认"
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSaveGroup(groupDraft);
              }}
            />
            {allCustomGroups.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {allCustomGroups.map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={`group-pill ${groupDraft === g ? "active" : ""}`}
                    onClick={() => setGroupDraft(g)}
                  >
                    {g}
                  </button>
                ))}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button
                type="button"
                className="btn-tonal"
                onClick={() => void handleSaveGroup("")}
              >
                移回默认
              </button>
              <button
                type="button"
                className="btn-tonal surface"
                onClick={() => setGroupDialogBook(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-filled"
                onClick={() => void handleSaveGroup(groupDraft)}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteDialogBook && (
        <div className="modal-mask" onClick={() => setDeleteDialogBook(null)}>
          <div
            style={{
              width: 360,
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
            <div style={{ fontSize: 13.5, fontWeight: 650 }}>确认删除书籍？</div>
            <div style={{ fontSize: 12.5, color: "var(--savor-ink-2)", lineHeight: 1.6 }}>
              将从 Folio 本地书库删除《{deleteDialogBook.title}》及其本地副本、总结和高亮记录（不会影响你原磁盘中的源文件）。
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button
                type="button"
                className="btn-tonal surface"
                onClick={() => setDeleteDialogBook(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-filled"
                style={{ background: "var(--folio-danger)" }}
                onClick={() => void handleConfirmDelete()}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
