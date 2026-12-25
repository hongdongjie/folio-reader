import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_MOBILE_READER_SETTINGS,
  type MobileBookRecord,
  type MobileBookView,
  type MobileCoreService,
  type MobileReaderSettings,
  type MobileSnapshotSource,
  type MobileSyncStatusState,
} from "@shared/contracts";
import { installGlobalBackHandler } from "./components/backStack";
import {
  createPreviewFallbackService,
  MobileServiceProvider,
  useMobileService,
} from "./components/serviceContext";
import {
  applyThemeToDocument,
  getThemeAppearance,
  installInsetsBridge,
  resolveMobileTheme,
} from "./components/theme";
import { ToastViewport } from "./components/toast";
import { BookshelfScreen } from "./screens/BookshelfScreen";
import {
  EpubReaderScreen,
  type EpubExternalNavTarget,
} from "./screens/EpubReaderScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import {
  SummaryCardScreen,
  type SummaryJumpTarget,
} from "./screens/SummaryCardScreen";

type RouteState =
  | { screen: "bookshelf" }
  | { screen: "summary"; bookHash: string }
  | { screen: "epub"; bookHash: string }
  | { screen: "settings"; section?: "webdav" | "siyuan" | "ai" };

function mergeBooksPreservingHydrated(
  prev: MobileBookRecord[],
  incoming: MobileBookRecord[],
): MobileBookRecord[] {
  if (prev.length === 0) return incoming;
  const prevById = new Map(prev.map((b) => [b.id, b]));
  return incoming.map((book) => {
    const old = prevById.get(book.id);
    if (!old || old.epubRevision !== book.epubRevision) return book;
    const coverDataUrl = book.coverDataUrl ?? old.coverDataUrl;
    const author = book.author || old.author;
    if (coverDataUrl === book.coverDataUrl && author === book.author) return book;
    return { ...book, coverDataUrl, author };
  });
}

function MobileAppInner() {
  const service = useMobileService();

  const [route, setRoute] = useState<RouteState>({ screen: "bookshelf" });
  const [settings, setSettings] = useState<MobileReaderSettings>(DEFAULT_MOBILE_READER_SETTINGS);
  const [books, setBooks] = useState<MobileBookRecord[]>([]);
  const [booksLoading, setBooksLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState<MobileSyncStatusState>(() =>
    service.getSyncStatus(),
  );
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  const [epubNavTarget, setEpubNavTarget] = useState<EpubExternalNavTarget | null>(null);
  const [summaryJumpTarget, setSummaryJumpTarget] = useState<SummaryJumpTarget | null>(null);

  const refreshBooks = useCallback(async () => {
    try {
      const list = await service.listBooks();
      setBooks((prev) => mergeBooksPreservingHydrated(prev, list));
    } finally {
      setBooksLoading(false);
    }
  }, [service]);

  // Register global Android back stack handler
  useEffect(() => {
    return installGlobalBackHandler();
  }, []);

  // Watch system prefers-color-scheme changes
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Initialize service, subscribe to sync status, then chain native insets bridge
  useEffect(() => {
    let cancelled = false;
    let unsubInsets: (() => void) | null = null;
    const unsubSync = service.subscribeSyncStatus((next) => {
      setSyncStatus(next);
      if ((next.phase === "synced" || next.phase === "warning") && !next.busy) {
        void service
          .listBooks()
          .then((list) => {
            if (!cancelled) {
              setBooks((prev) => mergeBooksPreservingHydrated(prev, list));
            }
          })
          .catch(() => {});
      }
    });

    void service
      .init()
      .then(async () => {
        if (cancelled) return;
        unsubInsets = installInsetsBridge();
        const [loadedSettings, loadedBooks] = await Promise.all([
          service.getSettings(),
          service.listBooks(),
        ]);
        if (cancelled) return;
        setSettings(loadedSettings);
        setBooks(loadedBooks);
        setSyncStatus(service.getSyncStatus());
        setBooksLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          unsubInsets = installInsetsBridge();
          setBooksLoading(false);
        }
      });

    return () => {
      cancelled = true;
      unsubSync();
      unsubInsets?.();
    };
  }, [service]);

  const resolvedTheme = useMemo(
    () => resolveMobileTheme(settings.theme, systemDark),
    [settings.theme, systemDark],
  );

  // Sync resolved Savor theme to DOM & native Android status/nav bars
  useEffect(() => {
    applyThemeToDocument(resolvedTheme);
    const { dark, bgHex } = getThemeAppearance(resolvedTheme);
    void service.setAppearance(dark, bgHex).catch(() => {});
  }, [resolvedTheme, service]);

  const handlePatchSettings = useCallback(
    (patch: Partial<MobileReaderSettings>) => {
      setSettings((prev) => ({ ...prev, ...patch }));
      void service
        .updateSettings(patch)
        .then((saved) => setSettings(saved))
        .catch(() => {});
    },
    [service],
  );

  const handleOpenBook = useCallback((bookHash: string, view: MobileBookView) => {
    setEpubNavTarget(null);
    setSummaryJumpTarget(null);
    setRoute(view === "summary" ? { screen: "summary", bookHash } : { screen: "epub", bookHash });
  }, []);

  const handleBackToBookshelf = useCallback(() => {
    setRoute({ screen: "bookshelf" });
    void refreshBooks();
  }, [refreshBooks]);

  const handleSwitchToEpub = useCallback(
    (bookHash: string, source?: MobileSnapshotSource) => {
      if (source) {
        setEpubNavTarget({
          spineHref: source.spineHref,
          chapterIndex: source.chapterIndex,
          textQuote: source.textQuote,
        });
      } else {
        setEpubNavTarget(null);
      }
      setRoute({ screen: "epub", bookHash });
    },
    [],
  );

  const handleSwitchToSummary = useCallback(
    (bookHash: string, target?: SummaryJumpTarget) => {
      setSummaryJumpTarget(target ?? null);
      setRoute({ screen: "summary", bookHash });
    },
    [],
  );

  return (
    <div className="m-app" data-theme={resolvedTheme}>
      {route.screen === "bookshelf" && (
        <BookshelfScreen
          books={books}
          loading={booksLoading}
          settings={settings}
          syncStatus={syncStatus}
          onRefreshBooks={refreshBooks}
          onUpdateBooksLocal={setBooks}
          onPatchSettings={handlePatchSettings}
          onOpenBook={handleOpenBook}
          onOpenSettings={(section) => setRoute({ screen: "settings", section })}
        />
      )}

      {route.screen === "summary" && (
        <SummaryCardScreen
          bookHash={route.bookHash}
          settings={settings}
          jumpTarget={summaryJumpTarget}
          onConsumeJumpTarget={() => setSummaryJumpTarget(null)}
          onPatchSettings={handlePatchSettings}
          onBack={handleBackToBookshelf}
          onSwitchToEpub={(source) => handleSwitchToEpub(route.bookHash, source)}
          onOpenAiSettings={() => setRoute({ screen: "settings", section: "ai" })}
        />
      )}

      {route.screen === "epub" && (
        <EpubReaderScreen
          bookHash={route.bookHash}
          settings={settings}
          resolvedTheme={resolvedTheme}
          navTarget={epubNavTarget}
          onConsumeNavTarget={() => setEpubNavTarget(null)}
          onPatchSettings={handlePatchSettings}
          onBack={handleBackToBookshelf}
          onSwitchToSummary={(target) => handleSwitchToSummary(route.bookHash, target)}
          onOpenAiSettings={() => setRoute({ screen: "settings", section: "ai" })}
        />
      )}

      {route.screen === "settings" && (
        <SettingsScreen
          settings={settings}
          syncStatus={syncStatus}
          initialSection={route.section}
          onPatchSettings={handlePatchSettings}
          onRefreshBooks={refreshBooks}
          onBack={handleBackToBookshelf}
        />
      )}

      <ToastViewport />
    </div>
  );
}

export interface MobileAppProps {
  service?: MobileCoreService;
}

export function App({ service }: MobileAppProps) {
  const activeService = useMemo(
    () => service ?? createPreviewFallbackService(),
    [service],
  );

  return (
    <MobileServiceProvider service={activeService}>
      <MobileAppInner />
    </MobileServiceProvider>
  );
}

export default App;
