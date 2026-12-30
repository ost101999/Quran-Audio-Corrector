import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  FileText,
  Loader2,
  MapPin,
  MousePointerClick,
  Pencil,
  Save,
  Search,
  Square,
  X,
} from 'lucide-react';

interface SurahMeta {
  id: number;
  name: string;
  ayahCount: number;
  startPage: number;
}

interface PageWord {
  uthmani: string;
  wIdx: number;
  flatIdx: number | null;
  isMark: boolean;
}

interface PageAyah {
  surah: number;
  ayah: number;
  words: PageWord[];
}

interface MushafLineItem {
  kind: 'word' | 'end' | 'mark';
  t?: string;
  e?: number;
  s: number;
  a: number;
  flatIdx?: number | null;
}

interface MushafLine {
  l: number;
  items: MushafLineItem[];
}

interface SurahStartMarker {
  s: number;
  beforeLine: number;
}

interface TrackerPosition {
  locked: boolean;
  cursorIdx: number;
  page: number;
  surah: number;
  ayah: number;
  wordIdx: number;
  uthmaniWord: string;
  offTrack?: boolean;
  offTrackTargetIdx?: number | null;
  offTrackPage?: number | null;
  localSearchRange?: { minPage: number; maxPage: number } | null;
  mushaf620Page?: number | null;
  mushaf620YFrac?: number | null;
}

interface TrackerTelemetry {
  receivingSpeech?: boolean;
  isResyncing?: boolean;
  waitingForSpeech?: boolean;
  offTrackPage?: number | null;
  lastHeardText?: string;
}

interface TrackerSnapshotState {
  active: boolean;
  trackingOnly?: boolean;
  asrStatus: { state: string; device: string; loadMs: number; error?: string };
  student: { id: string; name: string; sourcePdfPath: string };
  telemetry?: TrackerTelemetry;
  position: TrackerPosition;
}

interface LineLayoutInfo {
  fontSize: number;
  mode: 'justify' | 'center';
}

interface NextPagePreview {
  page: number;
  wordsText: string;
  surahName?: string | null;
}

interface QuranSearchHit {
  flatIdx: number;
  page: number;
  surah: number;
  surahName: string;
  ayah: number;
  line: number | null;
  snippetTokens: Array<{ text: string; isMatch: boolean }>;
  snippetText: string;
  rank: number;
}

interface PdfPageData {
  page: number;
  imageDataUrl: string;
  width: number;
  height: number;
  pdfPage: number;
  totalPdfPages: number;
  layoutKind: 'mushaf620' | 'mushaf604';
  mtimeMs: number;
  size: number;
  sourcePdfPath: string;
}

interface PdfImgRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PdfBookmarkItem {
  title: string;
  pdfPage: number | null;
  stdPage: number | null;
  depth: number;
}

type DrawTool = 'white-box' | 'yellow-marker' | 'blue-marker';
type AnnotHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move';

interface PendingAnnotation {
  id: string;
  stdPage: number;
  tool: DrawTool;
  nx1: number;
  ny1: number;
  nx2: number;
  ny2: number;
}

interface PendingBookmarkUpdate {
  outlineIndex: number;
  expectedTitle: string;
  targetStdPage?: number;
  newTitle?: string;
}

interface ExistingPdfAnnotation {
  stdPage: number;
  annotIndex: number;
  subtype: string;
  nm: string;
  nx1: number;
  ny1: number;
  nx2: number;
  ny2: number;
}

const existingAnnotKey = (a: { stdPage: number; annotIndex: number }) => `${a.stdPage}:${a.annotIndex}`;

const clampUnit = (v: number) => Math.max(0, Math.min(1, v));

function previewRenameDefaultPageTitle(oldTitle: string, newPage: number): { changed: boolean; title: string } {
  const raw = String(oldTitle ?? '')
    .replace(/[\u200e\u200f\u061c\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ');
  const pageNum = Math.max(1, Math.trunc(Number(newPage) || 1));
  for (const re of [/^(\s*page\s*)(\d+)(\s*)$/i, /^(\s*p\.?\s*)(\d+)(\s*)$/i]) {
    const m = re.exec(raw);
    if (m) return { changed: true, title: `${m[1]}${pageNum}${m[3]}` };
  }
  for (const re of [/^(\s*صفحة\s*)([\d٠-٩]+)(\s*)$/, /^(\s*ص\.?\s*)([\d٠-٩]+)(\s*)$/]) {
    const m = re.exec(raw);
    if (m) {
      const ar = /[٠-٩]/.test(m[2]);
      const fmt = ar ? String(pageNum).replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[Number(d)]) : String(pageNum);
      return { changed: true, title: `${m[1]}${fmt}${m[3]}` };
    }
  }
  return { changed: false, title: String(oldTitle ?? '') };
}

function getPdfLineGridSpec(layoutKind: 'mushaf620' | 'mushaf604', stdPage: number) {
  if (layoutKind === 'mushaf620') {
    if (stdPage === 1) return { topFrac: 0.116, botFrac: 0.520, startL: 2, count: 7 };
    if (stdPage === 2) return { topFrac: 0.596, botFrac: 0.955, startL: 3, count: 6 };
    return { topFrac: 0.0624, botFrac: 0.9582, startL: 1, count: 15 };
  }
  if (stdPage <= 2) {
    return { topFrac: 0.25, botFrac: 0.77, startL: stdPage === 1 ? 2 : 3, count: stdPage === 1 ? 7 : 6 };
  }
  return { topFrac: 0.072, botFrac: 0.918, startL: 1, count: 15 };
}

function computePdfLineBand(
  layoutKind: 'mushaf620' | 'mushaf604',
  stdPage: number,
  lineNum: number,
  imgHeight: number,
  lineHeightMultiplier = 5
) {
  const { topFrac, botFrac, startL, count } = getPdfLineGridSpec(layoutKind, stdPage);
  const idx = Math.max(0, Math.min(count - 1, lineNum - startL));
  const lineFracH = (botFrac - topFrac) / Math.max(1, count);
  const centerFrac = topFrac + (idx + 0.5) * lineFracH;
  const lineH = Math.max(14, lineFracH * imgHeight);
  const centerY = centerFrac * imgHeight;
  const bandHeight = Math.round(lineH * lineHeightMultiplier);
  const bandTop = Math.round(centerY - bandHeight / 2);
  return { centerY, lineH, bandTop, bandHeight };
}

const JUZ_START_PAGES = [
  1, 22, 42, 62, 82, 102, 121, 142, 162, 182,
  201, 222, 242, 262, 282, 302, 322, 342, 362, 382,
  402, 422, 442, 462, 482, 502, 522, 542, 562, 582,
];

const JUZ_NAMES = [
  'الأول', 'الثاني', 'الثالث', 'الرابع', 'الخامس',
  'السادس', 'السابع', 'الثامن', 'التاسع', 'العاشر',
  'الحادي عشر', 'الثاني عشر', 'الثالث عشر', 'الرابع عشر', 'الخامس عشر',
  'السادس عشر', 'السابع عشر', 'الثامن عشر', 'التاسع عشر', 'العشرون',
  'الحادي والعشرون', 'الثاني والعشرون', 'الثالث والعشرون', 'الرابع والعشرون', 'الخامس والعشرون',
  'السادس والعشرون', 'السابع والعشرون', 'الثامن والعشرون', 'التاسع والعشرون', 'الثلاثون',
];

const PEEK_DURATION_MS = 8000;
const MUSHAF_FONT_FAMILY = '"KFGQPC Uthmanic Script HAFS", "UthmanicHafs1 Ver18", "Traditional Arabic", serif';
const DIGITS_FONT_FAMILY = '"Segoe UI Variable", "Segoe UI", "Tahoma", sans-serif';
const TITLE_ACME_FONT_FAMILY = '"Acme", "Segoe UI Variable", "Tahoma", sans-serif';

function getJuzNameForPage(pageNum: number): string {
  let idx = 0;
  for (let i = 0; i < JUZ_START_PAGES.length; i++) {
    if (pageNum >= JUZ_START_PAGES[i]) {
      idx = i;
    } else {
      break;
    }
  }
  return JUZ_NAMES[idx] || JUZ_NAMES[0];
}

function toHindiDigits(val: number | string): string {
  return String(val ?? '').replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);
}

function parseLocalizedPageNumber(raw: string): number {
  const normalized = String(raw || '').replace(/[٠-٩]/g, ch => String('٠١٢٣٤٥٦٧٨٩'.indexOf(ch)));
  const cleaned = normalized.replace(/[^\d]/g, '');
  if (!cleaned) return NaN;
  return Number.parseInt(cleaned, 10);
}

// Map Tanzil / Quran.com Unicode diacritics to the KFGQPC Uthmanic Hafs v20 glyph slots
function formatUthmaniForKfgqpc(raw: string): string {
  return String(raw || '')
    .replace(/([\u064B\u064C\u064D])[\u06ED\u06E2]/g, '$1')
    .replace(/\u0626([\u064D\u0650])(?=$|\s)/g, '\u0649\u0654$1')
    .replace(/\u0652/g, '\u06E1')
    .replace(/\u06DF/g, '\u0652')
    .replace(/\u06E3/g, '\u06DC')
    .replace(/\u06EB/g, '');
}

export default function TrackerMushafView() {
  const [trackerState, setTrackerState] = useState<TrackerSnapshotState | null>(null);
  const [surahs, setSurahs] = useState<SurahMeta[]>([]);
  const [displayedPage, setDisplayedPage] = useState<number>(1);
  const [pageAyahs, setPageAyahs] = useState<PageAyah[]>([]);
  const [mushafLines, setMushafLines] = useState<MushafLine[]>([]);
  const [surahStarts, setSurahStarts] = useState<SurahStartMarker[]>([]);
  const [editingPage, setEditingPage] = useState<boolean>(false);
  const [pageInput, setPageInput] = useState<string>('1');
  const [isPeeking, setIsPeeking] = useState<boolean>(false);
  const [pageOpacity, setPageOpacity] = useState<number>(1.0);
  const [summonFlashTick, setSummonFlashTick] = useState<number>(0);
  const [interactiveOverride, setInteractiveOverride] = useState<boolean>(false);
  const [explicitClickThrough, setExplicitClickThrough] = useState<boolean>(false);
  const [opacityToast, setOpacityToast] = useState<string | null>(null);
  const [boxWidth, setBoxWidth] = useState<number>(() => Math.max(300, (window.innerWidth || 808) - 40));
  const [boxHeight, setBoxHeight] = useState<number>(() => Math.max(400, (window.innerHeight || 1265) - 130));
  const [fontLoadedTick, setFontLoadedTick] = useState<number>(0);
  const [lineLayouts, setLineLayouts] = useState<Record<number, LineLayoutInfo>>({});
  const [prevPagePreview, setPrevPagePreview] = useState<NextPagePreview | null>(null);
  const [nextPagePreview, setNextPagePreview] = useState<NextPagePreview | null>(null);
  const [prevPagePreview620, setPrevPagePreview620] = useState<NextPagePreview | null>(null);
  const [nextPagePreview620, setNextPagePreview620] = useState<NextPagePreview | null>(null);
  const [viewMode, setViewMode] = useState<'pdf' | 'digital'>('pdf');
  const [pdfPageData, setPdfPageData] = useState<PdfPageData | null>(null);
  const [pdfInitialChecked, setPdfInitialChecked] = useState<boolean>(false);
  const [pdfImgRect, setPdfImgRect] = useState<PdfImgRect | null>(null);
  const [showBookmarksSidebar, setShowBookmarksSidebar] = useState<boolean>(false);
  const [bookmarksLoading, setBookmarksLoading] = useState<boolean>(false);
  const [bookmarks, setBookmarks] = useState<PdfBookmarkItem[]>([]);
  const [updatingBookmarkIdx, setUpdatingBookmarkIdx] = useState<number | null>(null);
  const [editingBookmarkIdx, setEditingBookmarkIdx] = useState<number | null>(null);
  const [editingBookmarkTitle, setEditingBookmarkTitle] = useState<string>('');
  const [drawMode, setDrawMode] = useState<boolean>(false);
  const [drawTool, setDrawTool] = useState<DrawTool>('white-box');
  const [pendingAnnots, setPendingAnnots] = useState<PendingAnnotation[]>([]);
  const [pendingBookmarkUpdates, setPendingBookmarkUpdates] = useState<PendingBookmarkUpdate[]>([]);
  const pendingBookmarkUpdatesRef = useRef<PendingBookmarkUpdate[]>([]);
  useEffect(() => { pendingBookmarkUpdatesRef.current = pendingBookmarkUpdates; }, [pendingBookmarkUpdates]);
  const [existingPageAnnots, setExistingPageAnnots] = useState<ExistingPdfAnnotation[]>([]);
  const [pendingAnnotDeletions, setPendingAnnotDeletions] = useState<ExistingPdfAnnotation[]>([]);
  const [selectedExistingKey, setSelectedExistingKey] = useState<string | null>(null);
  const existingPageAnnotsRef = useRef<ExistingPdfAnnotation[]>([]);
  const pendingAnnotDeletionsRef = useRef<ExistingPdfAnnotation[]>([]);
  useEffect(() => { existingPageAnnotsRef.current = existingPageAnnots; }, [existingPageAnnots]);
  useEffect(() => { pendingAnnotDeletionsRef.current = pendingAnnotDeletions; }, [pendingAnnotDeletions]);
  const [selectedAnnotId, setSelectedAnnotId] = useState<string | null>(null);
  const [draftAnnot, setDraftAnnot] = useState<PendingAnnotation | null>(null);
  const [savingAnnots, setSavingAnnots] = useState<boolean>(false);
  const [showSearchBar, setShowSearchBar] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchLoading, setSearchLoading] = useState<boolean>(false);
  const [searchResults, setSearchResults] = useState<QuranSearchHit[]>([]);
  const [activeSearchIdx, setActiveSearchIdx] = useState<number>(-1);
  const [redAckActive, setRedAckActive] = useState<boolean>(false);
  const [bandRect, setBandRect] = useState<{ top: number; height: number; visible: boolean }>({
    top: 0,
    height: 28,
    visible: false,
  });

  const linesContainerRef = useRef<HTMLDivElement | null>(null);
  const pdfContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchSeqRef = useRef<number>(0);
  const redPressTimerRef = useRef<number | null>(null);
  const redPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const redLongPressFiredRef = useRef<boolean>(false);
  const redAckTimerRef = useRef<number | null>(null);
  const pdfCacheRef = useRef<Map<string, PdfPageData>>(new Map());
  const pdfReqSeqRef = useRef<number>(0);
  const activePdfSourceRef = useRef<string>('');
  const measureHostRef = useRef<HTMLDivElement | null>(null);
  const lineRowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const pageInputRef = useRef<HTMLInputElement | null>(null);
  const lastTrackedCursorRef = useRef<number>(-1);
  const latestTrackedPageRef = useRef<number>(1);
  const displayedPageRef = useRef<number>(1);
  const loadedPageRef = useRef<number>(0);
  const manualPeekUntilRef = useRef<number>(0);
  const peekTimerRef = useRef<number | null>(null);
  const opacityToastTimerRef = useRef<number | null>(null);
  const clickThroughDelayTimerRef = useRef<number | null>(null);
  const numpadTriggeredRef = useRef<boolean>(false);
  const xodoTargetPageRef = useRef<number>(1);
  const lastMouseNavAtRef = useRef<number>(0);
  const drawModeRef = useRef<boolean>(false);
  const showBookmarksSidebarRef = useRef<boolean>(false);
  const drawToolRef = useRef<DrawTool>('white-box');
  const draftAnnotRef = useRef<PendingAnnotation | null>(null);
  const drawDragRef = useRef<{
    kind: 'create' | 'edit';
    handle?: AnnotHandle;
    id?: string;
    startX: number;
    startY: number;
    orig?: PendingAnnotation;
    stageRect: DOMRect;
  } | null>(null);
  const savePendingAnnotsRef = useRef<(opts?: { reopenXodo?: boolean }) => Promise<void>>(async () => {});
  const undoPageAnnotRef = useRef<() => void>(() => {});
  const deleteSelectedAnnotRef = useRef<() => void>(() => {});
  const ctrlSHoldTimerRef = useRef<number | null>(null);
  const ctrlSHoldFiredRef = useRef<boolean>(false);
  const isPdfDisplayActiveRef = useRef<boolean>(false);
  const isMushaf620LayoutRef = useRef<boolean>(false);

  useEffect(() => {
    drawModeRef.current = drawMode;
    if (drawMode && peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
  }, [drawMode]);
  useEffect(() => {
    showBookmarksSidebarRef.current = showBookmarksSidebar;
    if (showBookmarksSidebar && peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
  }, [showBookmarksSidebar]);
  useEffect(() => { drawToolRef.current = drawTool; }, [drawTool]);

  const isClickThrough = !drawMode && !interactiveOverride && (pageOpacity < 0.99 || explicitClickThrough);

  const showToast = useCallback((msg: string, durationMs = 1050) => {
    setOpacityToast(msg);
    if (opacityToastTimerRef.current !== null) {
      window.clearTimeout(opacityToastTimerRef.current);
    }
    opacityToastTimerRef.current = window.setTimeout(() => {
      opacityToastTimerRef.current = null;
      setOpacityToast(null);
    }, durationMs);
  }, []);

  const loadPage = useCallback(async (pageNum: number) => {
    const api = window.correctorAPI;
    if (!api?.getTrackerPage) return;
    const p = Math.max(1, Math.min(604, Math.trunc(Number(pageNum) || 1)));
    loadedPageRef.current = p;
    displayedPageRef.current = p;
    setDisplayedPage(p);
    setPageInput(String(p));
    try {
      const res = await api.getTrackerPage(p);
      if (loadedPageRef.current !== p) return;
      if (res?.surahs && res.surahs.length > 0) setSurahs(res.surahs);
      setPageAyahs(res?.ayahs || []);
      setMushafLines(Array.isArray(res?.mushafLines) ? res.mushafLines : []);
      setSurahStarts(Array.isArray(res?.surahStarts) ? res.surahStarts : []);
      setPrevPagePreview(res?.prevPagePreview || null);
      setNextPagePreview(res?.nextPagePreview || null);
      setPrevPagePreview620(res?.prevPagePreview620 || res?.prevPagePreview || null);
      setNextPagePreview620(res?.nextPagePreview620 || res?.nextPagePreview || null);
    } catch { /* ignore */ }
  }, []);

  const cancelPeek = useCallback((returnToTracked = false) => {
    manualPeekUntilRef.current = 0;
    setIsPeeking(false);
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    if (returnToTracked && latestTrackedPageRef.current && latestTrackedPageRef.current !== loadedPageRef.current) {
      void loadPage(latestTrackedPageRef.current);
    }
  }, [loadPage]);

  const peekPage = useCallback((pageNum: number, opts?: { persistent?: boolean }) => {
    const p = Math.max(1, Math.min(604, Math.trunc(Number(pageNum) || 1)));
    const persistent = Boolean(opts?.persistent);
    manualPeekUntilRef.current = persistent ? Number.MAX_SAFE_INTEGER : (Date.now() + PEEK_DURATION_MS);
    setIsPeeking(true);
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
    void loadPage(p);
    if (!persistent && !drawModeRef.current && !showBookmarksSidebarRef.current) {
      peekTimerRef.current = window.setTimeout(() => {
        peekTimerRef.current = null;
        if (drawModeRef.current || showBookmarksSidebarRef.current) return;
        manualPeekUntilRef.current = 0;
        setIsPeeking(false);
        if (latestTrackedPageRef.current && latestTrackedPageRef.current !== loadedPageRef.current) {
          void loadPage(latestTrackedPageRef.current);
        }
      }, PEEK_DURATION_MS);
    }
  }, [loadPage]);

  const closeSearchBar = useCallback(() => {
    setShowSearchBar(false);
    if (manualPeekUntilRef.current === Number.MAX_SAFE_INTEGER) {
      manualPeekUntilRef.current = Date.now() + PEEK_DURATION_MS;
      if (peekTimerRef.current !== null) window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = window.setTimeout(() => {
        peekTimerRef.current = null;
        if (drawModeRef.current || showBookmarksSidebarRef.current) return;
        manualPeekUntilRef.current = 0;
        setIsPeeking(false);
        if (latestTrackedPageRef.current && latestTrackedPageRef.current !== loadedPageRef.current) {
          void loadPage(latestTrackedPageRef.current);
        }
      }, PEEK_DURATION_MS);
    }
  }, [loadPage]);

  useEffect(() => {
    const api = window.correctorAPI;
    if (!api) return;
    let alive = true;

    void document.fonts?.ready?.then(() => {
      if (alive) setFontLoadedTick(t => t + 1);
    });

    void api.getTrackerSurahs?.().then((list) => {
      if (alive && Array.isArray(list)) setSurahs(list);
    }).catch(() => {});

    void api.getTrackerState?.().then((st) => {
      if (!alive || !st) return;
      setTrackerState(st);
      const targetPage = st.position?.page || 1;
      lastTrackedCursorRef.current = st.position?.cursorIdx ?? -1;
      latestTrackedPageRef.current = targetPage;
      void loadPage(targetPage);
    }).catch(() => {});

    const unsubState = api.onTrackerState?.((st) => {
      if (!alive || !st) return;
      setTrackerState(st);
      const nextCursor = st.position?.cursorIdx ?? -1;
      const nextPage = (isMushaf620LayoutRef.current && st.position?.mushaf620Page)
        ? st.position.mushaf620Page
        : (st.position?.page || 1);
      latestTrackedPageRef.current = nextPage;

      if (nextCursor !== lastTrackedCursorRef.current || nextPage !== loadedPageRef.current) {
        lastTrackedCursorRef.current = nextCursor;
        const currentlyPeeking = Date.now() < manualPeekUntilRef.current;
        const lockedByUi = drawModeRef.current || showBookmarksSidebarRef.current;
        if (!currentlyPeeking && !lockedByUi && nextPage !== loadedPageRef.current) {
          void loadPage(nextPage);
        }
      }
    });

    const unsubClickThrough = api.onTrackerClickThroughChanged?.((enabled) => {
      if (!alive) return;
      if (!enabled) {
        setInteractiveOverride(true);
        setExplicitClickThrough(false);
        showToast('وضع التحكم الكامل', 1000);
      } else {
        setInteractiveOverride(false);
      }
    });

    const unsubSummoned = api.onTrackerSummoned?.(() => {
      if (!alive) return;
      setSummonFlashTick(t => t + 1);
      void api.getTrackerState?.().then((st) => {
        if (!alive || !st) return;
        setTrackerState(st);
      }).catch(() => {});
    });

    return () => {
      alive = false;
      if (peekTimerRef.current !== null) {
        window.clearTimeout(peekTimerRef.current);
        peekTimerRef.current = null;
      }
      if (opacityToastTimerRef.current !== null) {
        window.clearTimeout(opacityToastTimerRef.current);
        opacityToastTimerRef.current = null;
      }
      if (clickThroughDelayTimerRef.current !== null) {
        window.clearTimeout(clickThroughDelayTimerRef.current);
        clickThroughDelayTimerRef.current = null;
      }
      if (unsubState) unsubState();
      if (unsubClickThrough) unsubClickThrough();
      if (unsubSummoned) unsubSummoned();
    };
  }, [loadPage, showToast]);

  // Sync Electron click-through state whenever isClickThrough changes
  useEffect(() => {
    if (clickThroughDelayTimerRef.current !== null) {
      window.clearTimeout(clickThroughDelayTimerRef.current);
      clickThroughDelayTimerRef.current = null;
    }
    if (isClickThrough && numpadTriggeredRef.current) {
      numpadTriggeredRef.current = false;
      clickThroughDelayTimerRef.current = window.setTimeout(() => {
        clickThroughDelayTimerRef.current = null;
        void window.correctorAPI?.trackerSetClickThrough?.(true);
      }, 750);
    } else {
      numpadTriggeredRef.current = false;
      void window.correctorAPI?.trackerSetClickThrough?.(isClickThrough);
    }
  }, [isClickThrough]);

  // Numpad 0..9 transparency control + Ctrl+C to Xodo + Ctrl+F Xodo-style search + A Bookmarks
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyF') {
        e.preventDefault();
        setShowBookmarksSidebar(false);
        setShowSearchBar(true);
        window.setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }, 0);
        return;
      }

      if (e.code === 'Escape') {
        if (showSearchBar) {
          e.preventDefault();
          closeSearchBar();
          return;
        }
        if (drawModeRef.current) {
          e.preventDefault();
          setDrawMode(false);
          setSelectedAnnotId(null);
          setSelectedExistingKey(null);
          setDraftAnnot(null);
          return;
        }
        setShowBookmarksSidebar(false);
        return;
      }

      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyS') {
        e.preventDefault();
        if (!e.repeat && ctrlSHoldTimerRef.current === null) {
          ctrlSHoldFiredRef.current = false;
          ctrlSHoldTimerRef.current = window.setTimeout(() => {
            ctrlSHoldTimerRef.current = null;
            ctrlSHoldFiredRef.current = true;
            void savePendingAnnotsRef.current({ reopenXodo: true });
          }, 380);
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyW') {
        e.preventDefault();
        if (!e.repeat) {
          void savePendingAnnotsRef.current({ reopenXodo: false });
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyZ') {
        e.preventDefault();
        undoPageAnnotRef.current();
        return;
      }

      if ((e.code === 'Delete' || e.code === 'Backspace') && drawModeRef.current) {
        e.preventDefault();
        deleteSelectedAnnotRef.current();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyC') {
        e.preventDefault();
        const targetPage = xodoTargetPageRef.current || 1;
        void window.correctorAPI?.trackerOpenInXodo?.(targetPage);
        showToast('تم فتح الصفحة في Xodo', 1100);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyD') {
        e.preventDefault();
        if (!isPdfDisplayActiveRef.current) {
          showToast('وضع التعديل متاح مع مصحف الـ PDF فقط', 1400);
          return;
        }
        setDrawMode((prev) => {
          const next = !prev;
          if (next) {
            setShowSearchBar(false);
            setShowBookmarksSidebar(false);
            setInteractiveOverride(true);
            setExplicitClickThrough(false);
            showToast('وضع التعديل مفعّل — ارسم على الصفحة (D للخروج)', 1400);
          } else {
            setSelectedAnnotId(null);
            setSelectedExistingKey(null);
            setDraftAnnot(null);
            showToast('تم إغلاق وضع التعديل', 950);
          }
          return next;
        });
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyA') {
        e.preventDefault();
        setShowSearchBar(false);
        setShowBookmarksSidebar(prev => !prev);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'ArrowRight' || e.key === 'BrowserBack')) {
        e.preventDefault();
        const cur = displayedPageRef.current;
        if (cur < 604) peekPage(cur + 1);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'ArrowLeft' || e.key === 'BrowserForward')) {
        e.preventDefault();
        const cur = displayedPageRef.current;
        if (cur > 1) peekPage(cur - 1);
        return;
      }

      const m = /^Numpad([0-9])$/.exec(e.code);
      if (!m) return;
      const digit = Number(m[1]);
      const nextOpacity = digit === 0 ? 1.0 : digit / 10;
      e.preventDefault();
      numpadTriggeredRef.current = true;
      setPageOpacity(nextOpacity);
      setInteractiveOverride(false);
      setExplicitClickThrough(false);
      const pct = Math.round(nextOpacity * 100);
      showToast(nextOpacity < 0.99 ? `${pct}% • وضع الرؤية فقط` : '100% • تحكم كامل', 1100);
    };

    const stepPageByMouse = (delta: 1 | -1) => {
      const now = Date.now();
      if (now - lastMouseNavAtRef.current < 140) return;
      lastMouseNavAtRef.current = now;
      const cur = displayedPageRef.current;
      const next = cur + delta;
      if (next >= 1 && next <= 604) peekPage(next);
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        e.stopPropagation();
        stepPageByMouse(1);
      } else if (e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
        stepPageByMouse(-1);
      }
    };

    const onSideButtonSuppress = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const unsubNavPage = window.correctorAPI?.onTrackerNavPage?.((delta) => {
      if (delta > 0) stepPageByMouse(1);
      else if (delta < 0) stepPageByMouse(-1);
    });

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyS' || e.key === 'Control' || e.key === 'Meta') {
        if (ctrlSHoldTimerRef.current !== null) {
          window.clearTimeout(ctrlSHoldTimerRef.current);
          ctrlSHoldTimerRef.current = null;
          if (!ctrlSHoldFiredRef.current && e.code === 'KeyS') {
            showToast('اضغط مطوّلاً على Ctrl+S للحفظ وإعادة فتح Xodo (أو Ctrl+W للحفظ فقط)', 1800);
          }
        }
        ctrlSHoldFiredRef.current = false;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onSideButtonSuppress, true);
    window.addEventListener('auxclick', onSideButtonSuppress, true);
    return () => {
      if (ctrlSHoldTimerRef.current !== null) {
        window.clearTimeout(ctrlSHoldTimerRef.current);
        ctrlSHoldTimerRef.current = null;
      }
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onSideButtonSuppress, true);
      window.removeEventListener('auxclick', onSideButtonSuppress, true);
      unsubNavPage?.();
    };
  }, [showToast, showSearchBar, closeSearchBar, peekPage]);

  const navigateToSearchHit = useCallback((idx: number, hits: QuranSearchHit[] = searchResults) => {
    if (!Array.isArray(hits) || hits.length === 0) return;
    const wrapped = ((idx % hits.length) + hits.length) % hits.length;
    const hit = hits[wrapped];
    setActiveSearchIdx(wrapped);
    if (hit?.page) {
      peekPage(hit.page, { persistent: true });
    }
  }, [searchResults, peekPage]);

  useEffect(() => {
    if (!showSearchBar) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchLoading(false);
      setSearchResults([]);
      setActiveSearchIdx(-1);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      const api = window.correctorAPI;
      if (!api?.trackerSearchQuran) {
        if (searchSeqRef.current === seq) setSearchLoading(false);
        return;
      }
      void api.trackerSearchQuran({ query: q, maxResults: 80 })
        .then((res) => {
          if (searchSeqRef.current !== seq) return;
          const hits = Array.isArray(res?.results) ? res.results : [];
          setSearchResults(hits);
          if (hits.length > 0) {
            setActiveSearchIdx(0);
            if (hits[0]?.page) peekPage(hits[0].page, { persistent: true });
          } else {
            setActiveSearchIdx(-1);
          }
        })
        .catch(() => {
          if (searchSeqRef.current === seq) setSearchResults([]);
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearchLoading(false);
        });
    }, 140);
    return () => window.clearTimeout(timer);
  }, [showSearchBar, searchQuery, peekPage]);

  // Track inner lines container width AND height cleanly so all 15 lines always fit without clipping Line 1
  const studentPdfPath = trackerState?.student?.sourcePdfPath || '';
  const activePdfPath = studentPdfPath || pdfPageData?.sourcePdfPath || '';
  const lastStudentPdfPathRef = useRef<string>(studentPdfPath);
  useEffect(() => {
    const norm = (p: string) => p.trim().toLowerCase().replace(/\\/g, '/');
    const prevNorm = norm(lastStudentPdfPathRef.current);
    const nextNorm = norm(studentPdfPath);
    if (prevNorm !== nextNorm) {
      lastStudentPdfPathRef.current = studentPdfPath;
      activePdfSourceRef.current = studentPdfPath;
      setBookmarks([]);
      setPendingAnnots([]);
      setPendingBookmarkUpdates([]);
      setExistingPageAnnots([]);
      setPendingAnnotDeletions([]);
      setSelectedAnnotId(null);
      setSelectedExistingKey(null);
      setDraftAnnot(null);
      setDrawMode(false);
      if (pdfPageData && nextNorm && pdfPageData.sourcePdfPath && norm(pdfPageData.sourcePdfPath) !== nextNorm) {
        setPdfPageData(null);
      }
      if (peekTimerRef.current !== null) {
        window.clearTimeout(peekTimerRef.current);
        peekTimerRef.current = null;
      }
      manualPeekUntilRef.current = 0;
      setIsPeeking(false);
    }
  }, [studentPdfPath, pdfPageData]);
  const mushafFileBase = useMemo(() => {
    if (!activePdfPath) return '';
    const file = activePdfPath.split(/[\\/]/).pop() || '';
    return file.replace(/\.pdf$/i, '').trim();
  }, [activePdfPath]);
  const trackerStudentTitle = useMemo(() => {
    const rawName = (trackerState?.student?.name || '').trim();
    const isPlaceholder = !rawName || rawName === 'في انتظار فتح مصحف...' || rawName === 'طالب بدون اسم';
    const studentName = isPlaceholder ? '' : rawName;
    if (!studentName && !mushafFileBase) return null;
    let label = studentName || mushafFileBase;
    if (studentName && mushafFileBase) {
      const tagMatch = mushafFileBase.match(/(ورش|حفص|قالون|شعبة|الدوري|الشمرلي)/);
      if (tagMatch && !studentName.includes(tagMatch[1])) {
        label = `${studentName} (${tagMatch[1]})`;
      }
    }
    const tooltip = studentName && mushafFileBase && mushafFileBase !== studentName
      ? `${studentName} — ${mushafFileBase}`
      : (mushafFileBase || studentName);
    return {
      label,
      tooltip,
    };
  }, [trackerState?.student?.name, mushafFileBase]);
  const isPdfDisplayActive = viewMode === 'pdf' && Boolean(pdfPageData?.imageDataUrl);
  const activePrevPagePreview = (isPdfDisplayActive && pdfPageData?.layoutKind === 'mushaf620')
    ? (prevPagePreview620 || prevPagePreview)
    : prevPagePreview;
  const activeNextPagePreview = (isPdfDisplayActive && pdfPageData?.layoutKind === 'mushaf620')
    ? (nextPagePreview620 || nextPagePreview)
    : nextPagePreview;
  useEffect(() => {
    isPdfDisplayActiveRef.current = isPdfDisplayActive;
    isMushaf620LayoutRef.current = Boolean(isPdfDisplayActive && pdfPageData?.layoutKind === 'mushaf620');
  }, [isPdfDisplayActive, pdfPageData?.layoutKind]);

  const undoPageAnnot = useCallback(() => {
    const hasNewOnPage = pendingAnnots.some((a) => a.stdPage === displayedPage);
    if (hasNewOnPage) {
      setPendingAnnots((prev) => {
        const idx = [...prev].map((a, i) => (a.stdPage === displayedPage ? i : -1)).filter(i => i >= 0).pop();
        if (idx === undefined) return prev;
        setSelectedAnnotId(null);
        return prev.filter((_, i) => i !== idx);
      });
      return;
    }
    setPendingAnnotDeletions((prev) => {
      const idx = [...prev].map((a, i) => (a.stdPage === displayedPage ? i : -1)).filter(i => i >= 0).pop();
      if (idx === undefined) return prev;
      showToast('تم التراجع عن حذف العلامة', 1100);
      return prev.filter((_, i) => i !== idx);
    });
  }, [displayedPage, pendingAnnots, showToast]);
  useEffect(() => { undoPageAnnotRef.current = undoPageAnnot; }, [undoPageAnnot]);

  const deleteAnnotById = useCallback((id: string) => {
    setPendingAnnots((prev) => prev.filter((a) => a.id !== id));
    setSelectedAnnotId((cur) => (cur === id ? null : cur));
  }, []);

  const queueExistingAnnotDeletion = useCallback((target: ExistingPdfAnnotation) => {
    const key = existingAnnotKey(target);
    setPendingAnnotDeletions((prev) => (
      prev.some((d) => existingAnnotKey(d) === key) ? prev : [...prev, target]
    ));
    setSelectedExistingKey((cur) => (cur === key ? null : cur));
    showToast('تم تحديد العلامة للحذف — اضغط Ctrl+S للتأكيد', 1600);
  }, [showToast]);

  useEffect(() => {
    deleteSelectedAnnotRef.current = () => {
      if (selectedAnnotId) {
        deleteAnnotById(selectedAnnotId);
        return;
      }
      if (selectedExistingKey) {
        const found = existingPageAnnotsRef.current.find((a) => existingAnnotKey(a) === selectedExistingKey);
        if (found) queueExistingAnnotDeletion(found);
      }
    };
  }, [selectedAnnotId, selectedExistingKey, deleteAnnotById, queueExistingAnnotDeletion]);

  useEffect(() => {
    const el = linesContainerRef.current;
    if (!el) return;
    const updateSize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 40) setBoxWidth(w);
      if (h > 60) setBoxHeight(h);
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mushafLines.length, isPdfDisplayActive]);

  // Fetch and cache the student's actual PDF page image (with all Xodo marks, boxes, highlights, notes)
  const fetchStudentPdfPage = useCallback(async (pageNum: number, bypassCache = false) => {
    const api = window.correctorAPI;
    if (!api?.getTrackerPdfPage) return;
    const seq = ++pdfReqSeqRef.current;
    const hiddenForPage = pendingAnnotDeletionsRef.current
      .filter((d) => d.stdPage === pageNum)
      .map(({ nx1, ny1, nx2, ny2 }) => ({ nx1, ny1, nx2, ny2 }));
    const hiddenSig = hiddenForPage.length > 0
      ? `|h:${hiddenForPage.map((r) => `${r.nx1.toFixed(4)},${r.ny1.toFixed(4)},${r.nx2.toFixed(4)},${r.ny2.toFixed(4)}`).join(';')}`
      : '';
    const cachePrefix = studentPdfPath || activePdfSourceRef.current || '__auto__';
    const cacheKey = `${cachePrefix}|${pageNum}${hiddenSig}`;

    if (!bypassCache) {
      const cached = pdfCacheRef.current.get(cacheKey);
      if (cached) {
        setPdfPageData(cached);
        return;
      }
    }

    try {
      const res = await api.getTrackerPdfPage({
        page: pageNum,
        sourcePdfPath: studentPdfPath || undefined,
        prefetchAdjacent: hiddenForPage.length === 0,
        hiddenAnnotRects: hiddenForPage,
      });
      if (pdfReqSeqRef.current !== seq) return;
      if (res?.ok && res.imageDataUrl && res.width && res.height) {
        const resolvedSource = res.requestedPdfPath || studentPdfPath || res.sourcePdfPath || '';
        if (resolvedSource) activePdfSourceRef.current = resolvedSource;
        const item: PdfPageData = {
          page: pageNum,
          imageDataUrl: res.imageDataUrl,
          width: res.width,
          height: res.height,
          pdfPage: res.pdfPage || pageNum,
          totalPdfPages: res.totalPdfPages || 604,
          layoutKind: res.layoutKind || 'mushaf604',
          mtimeMs: res.mtimeMs || 0,
          size: res.size || 0,
          sourcePdfPath: res.sourcePdfPath || resolvedSource,
        };
        if (pdfCacheRef.current.size >= 24) {
          const oldest = pdfCacheRef.current.keys().next().value;
          if (oldest) pdfCacheRef.current.delete(oldest);
        }
        pdfCacheRef.current.set(cacheKey, item);
        if (resolvedSource && !hiddenSig) {
          pdfCacheRef.current.set(`${resolvedSource}|${pageNum}`, item);
        }
        setPdfPageData(item);
        setPdfInitialChecked(true);
      } else {
        setPdfPageData(null);
        setPdfInitialChecked(true);
      }
    } catch {
      if (pdfReqSeqRef.current === seq) {
        setPdfPageData(null);
        setPdfInitialChecked(true);
      }
    }
  }, [studentPdfPath]);

  const currentPageHiddenSig = useMemo(
    () => pendingAnnotDeletions
      .filter((d) => d.stdPage === displayedPage)
      .map((d) => `${d.annotIndex}`)
      .join(','),
    [pendingAnnotDeletions, displayedPage]
  );

  useEffect(() => {
    if (viewMode !== 'pdf') return;
    void fetchStudentPdfPage(displayedPage, false);
  }, [viewMode, displayedPage, studentPdfPath, currentPageHiddenSig, fetchStudentPdfPage]);

  const totalPendingChanges = pendingAnnots.length + pendingBookmarkUpdates.length + pendingAnnotDeletions.length;

  // Load existing PDF annotations on the current page when Edit Mode ('D') is active
  useEffect(() => {
    if (!drawMode || !isPdfDisplayActive) {
      setSelectedExistingKey(null);
      return;
    }
    const api = window.correctorAPI;
    if (!api?.listTrackerPageAnnotations) return;
    let alive = true;
    setSelectedExistingKey(null);
    void api.listTrackerPageAnnotations({
      sourcePdfPath: activePdfPath || undefined,
      page: displayedPage,
    })
      .then((res) => {
        if (!alive) return;
        setExistingPageAnnots(Array.isArray(res?.annotations) ? res.annotations : []);
      })
      .catch(() => {
        if (alive) setExistingPageAnnots([]);
      });
    return () => {
      alive = false;
    };
  }, [drawMode, isPdfDisplayActive, displayedPage, activePdfPath, pdfPageData?.mtimeMs]);

  const savePendingAnnots = useCallback(async (opts?: { reopenXodo?: boolean }) => {
    if (savingAnnots || (pendingAnnots.length === 0 && pendingBookmarkUpdates.length === 0 && pendingAnnotDeletions.length === 0)) return;
    const api = window.correctorAPI;
    if (!api?.saveTrackerAllChanges && !api?.saveTrackerAnnotations) return;
    const reopenXodo = Boolean(opts?.reopenXodo);
    setSavingAnnots(true);
    try {
      const annPayload = pendingAnnots.map(({ stdPage, tool, nx1, ny1, nx2, ny2 }) => ({
        stdPage,
        tool,
        nx1,
        ny1,
        nx2,
        ny2,
      }));
      const delPayload = pendingAnnotDeletions.map(({ stdPage, annotIndex, nm, subtype, nx1, ny1, nx2, ny2 }) => ({
        stdPage,
        annotIndex,
        nm,
        subtype,
        nx1,
        ny1,
        nx2,
        ny2,
      }));
      const res = api.saveTrackerAllChanges
        ? await api.saveTrackerAllChanges({
            sourcePdfPath: activePdfPath || undefined,
            annotations: annPayload,
            annotationDeletions: delPayload,
            bookmarkUpdates: pendingBookmarkUpdates,
            reopenXodo,
            reopenPage: displayedPageRef.current || displayedPage,
          })
        : await api.saveTrackerAnnotations!({
            sourcePdfPath: activePdfPath || undefined,
            annotations: annPayload,
          });
      if (res?.ok) {
        const anCount = ('annotationsWritten' in res ? res.annotationsWritten : ('written' in res ? res.written : 0)) ?? 0;
        const delCount = ('annotationsDeleted' in res ? res.annotationsDeleted : 0) ?? 0;
        const bmCount = ('bookmarksUpdated' in res ? res.bookmarksUpdated : 0) ?? 0;
        setPendingAnnots([]);
        setPendingBookmarkUpdates([]);
        setPendingAnnotDeletions([]);
        setSelectedAnnotId(null);
        setSelectedExistingKey(null);
        setDraftAnnot(null);
        pdfCacheRef.current.clear();
        void fetchStudentPdfPage(displayedPage, true);
        const parts: string[] = [];
        if (anCount > 0) parts.push(`${toHindiDigits(anCount)} رسم`);
        if (delCount > 0) parts.push(`حذف ${toHindiDigits(delCount)}`);
        if (bmCount > 0) parts.push(`${toHindiDigits(bmCount)} علامة`);
        const reopened = 'xodoReopened' in res && Boolean(res.xodoReopened);
        const xodoNote = reopened
          ? ' • أُعيد فتح Xodo على نفس الصفحة'
          : res.xodoClosed
            ? ' • أُغلق Xodo للحفظ'
            : (res.xodoCopySynced ? ' • تم التحديث في PDF وXodo' : '');
        showToast(`تم حفظ ${parts.join(' + ') || 'التعديلات'} ✓${xodoNote}`, 2200);
      } else {
        showToast(res?.error || 'تعذر حفظ التعديلات في ملف PDF', 2200);
      }
    } catch {
      showToast('تعذر حفظ التعديلات في ملف PDF', 2200);
    } finally {
      setSavingAnnots(false);
    }
  }, [savingAnnots, pendingAnnots, pendingBookmarkUpdates, pendingAnnotDeletions, activePdfPath, displayedPage, fetchStudentPdfPage, showToast]);
  useEffect(() => { savePendingAnnotsRef.current = savePendingAnnots; }, [savePendingAnnots]);

  const currentPageAnnots = useMemo(
    () => pendingAnnots.filter((a) => a.stdPage === displayedPage),
    [pendingAnnots, displayedPage]
  );

  const beginDrawCreate = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    if (!drawMode || ev.button !== 0) return;
    ev.stopPropagation();
    const stageRect = ev.currentTarget.getBoundingClientRect();
    const nx = clampUnit((ev.clientX - stageRect.left) / Math.max(1, stageRect.width));
    const ny = clampUnit((ev.clientY - stageRect.top) / Math.max(1, stageRect.height));
    drawDragRef.current = {
      kind: 'create',
      startX: nx,
      startY: ny,
      stageRect,
    };
    const initialDraft: PendingAnnotation = {
      id: `draft_${Date.now()}`,
      stdPage: displayedPage,
      tool: drawToolRef.current,
      nx1: nx,
      ny1: ny,
      nx2: nx,
      ny2: ny,
    };
    draftAnnotRef.current = initialDraft;
    setSelectedAnnotId(null);
    setDraftAnnot(initialDraft);
    ev.currentTarget.setPointerCapture?.(ev.pointerId);
  }, [drawMode, displayedPage]);

  const beginAnnotEdit = useCallback((ev: React.PointerEvent<HTMLElement>, annot: PendingAnnotation, handle: AnnotHandle) => {
    if (!drawMode || ev.button !== 0) return;
    ev.stopPropagation();
    const stageEl = ev.currentTarget.closest('[data-draw-stage="true"]') as HTMLElement | null;
    if (!stageEl) return;
    const stageRect = stageEl.getBoundingClientRect();
    const nx = clampUnit((ev.clientX - stageRect.left) / Math.max(1, stageRect.width));
    const ny = clampUnit((ev.clientY - stageRect.top) / Math.max(1, stageRect.height));
    drawDragRef.current = {
      kind: 'edit',
      handle,
      id: annot.id,
      startX: nx,
      startY: ny,
      orig: { ...annot },
      stageRect,
    };
    setSelectedAnnotId(annot.id);
    stageEl.setPointerCapture?.(ev.pointerId);
  }, [drawMode]);

  const handleDrawPointerMove = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = drawDragRef.current;
    if (!drag) return;
    ev.stopPropagation();
    const nx = clampUnit((ev.clientX - drag.stageRect.left) / Math.max(1, drag.stageRect.width));
    const ny = clampUnit((ev.clientY - drag.stageRect.top) / Math.max(1, drag.stageRect.height));

    if (drag.kind === 'create') {
      const prev = draftAnnotRef.current;
      if (!prev) return;
      const nextDraft: PendingAnnotation = {
        ...prev,
        nx1: Math.min(drag.startX, nx),
        ny1: Math.min(drag.startY, ny),
        nx2: Math.max(drag.startX, nx),
        ny2: Math.max(drag.startY, ny),
      };
      draftAnnotRef.current = nextDraft;
      setDraftAnnot(nextDraft);
      return;
    }

    if (drag.kind === 'edit' && drag.orig && drag.id) {
      const dx = nx - drag.startX;
      const dy = ny - drag.startY;
      const o = drag.orig;
      const handle = drag.handle || 'move';
      const minW = 0.015;
      const minH = 0.01;
      let next = { ...o };
      if (handle === 'move') {
        const w = o.nx2 - o.nx1;
        const h = o.ny2 - o.ny1;
        const nx1 = Math.max(0, Math.min(1 - w, o.nx1 + dx));
        const ny1 = Math.max(0, Math.min(1 - h, o.ny1 + dy));
        next = { ...o, nx1, ny1, nx2: nx1 + w, ny2: ny1 + h };
      } else {
        if (handle.includes('w')) next.nx1 = Math.max(0, Math.min(o.nx2 - minW, o.nx1 + dx));
        if (handle.includes('e')) next.nx2 = Math.min(1, Math.max(o.nx1 + minW, o.nx2 + dx));
        if (handle.includes('n')) next.ny1 = Math.max(0, Math.min(o.ny2 - minH, o.ny1 + dy));
        if (handle.includes('s')) next.ny2 = Math.min(1, Math.max(o.ny1 + minH, o.ny2 + dy));
      }
      setPendingAnnots((prev) => prev.map((a) => (a.id === drag.id ? next : a)));
    }
  }, []);

  const handleDrawPointerUp = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = drawDragRef.current;
    if (!drag) return;
    ev.stopPropagation();
    drawDragRef.current = null;
    try { ev.currentTarget.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }

    if (drag.kind === 'create') {
      const finalized = draftAnnotRef.current;
      draftAnnotRef.current = null;
      setDraftAnnot(null);
      if (finalized && finalized.nx2 - finalized.nx1 >= 0.012 && finalized.ny2 - finalized.ny1 >= 0.008) {
        const id = `pa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const created: PendingAnnotation = { ...finalized, id };
        setPendingAnnots((list) => [...list, created]);
        setSelectedAnnotId(id);
        setSelectedExistingKey(null);
      } else {
        // Simple click (not a drag): check if user clicked an existing PDF/Xodo annotation to select it for Delete
        const pad = 0.006;
        const deletedKeys = new Set(pendingAnnotDeletionsRef.current.map(existingAnnotKey));
        const hits = existingPageAnnotsRef.current.filter((a) => (
          !deletedKeys.has(existingAnnotKey(a)) &&
          drag.startX >= a.nx1 - pad &&
          drag.startX <= a.nx2 + pad &&
          drag.startY >= a.ny1 - pad &&
          drag.startY <= a.ny2 + pad
        ));
        if (hits.length > 0) {
          hits.sort((a, b) => ((a.nx2 - a.nx1) * (a.ny2 - a.ny1)) - ((b.nx2 - b.nx1) * (b.ny2 - b.ny1)));
          setSelectedExistingKey(existingAnnotKey(hits[0]));
          setSelectedAnnotId(null);
        } else {
          setSelectedExistingKey(null);
        }
      }
    }
  }, []);

  // Fetch PDF bookmarks whenever the Bookmarks sidebar is opened or the student PDF updates
  useEffect(() => {
    if (!showBookmarksSidebar) return;
    const api = window.correctorAPI;
    if (!api?.getTrackerBookmarks) return;
    let alive = true;
    setBookmarksLoading(true);
    void api.getTrackerBookmarks({ sourcePdfPath: activePdfPath || undefined })
      .then((res) => {
        if (!alive) return;
        const loaded = Array.isArray(res?.bookmarks) ? res.bookmarks : [];
        const pending = pendingBookmarkUpdatesRef.current;
        if (pending.length === 0) {
          setBookmarks(loaded);
        } else {
          setBookmarks(loaded.map((item, idx) => {
            const upd = pending.find(u => u.outlineIndex === idx);
            if (!upd) return item;
            let nextTitle = item.title;
            let nextStd = item.stdPage;
            if (upd.targetStdPage !== undefined) {
              nextStd = upd.targetStdPage;
              const auto = previewRenameDefaultPageTitle(nextTitle, upd.targetStdPage);
              if (auto.changed) nextTitle = auto.title;
            }
            if (upd.newTitle !== undefined) {
              nextTitle = upd.newTitle;
            }
            return { ...item, title: nextTitle, stdPage: nextStd };
          }));
        }
      })
      .catch(() => {
        if (alive) setBookmarks([]);
      })
      .finally(() => {
        if (alive) setBookmarksLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [showBookmarksSidebar, activePdfPath, pdfPageData?.mtimeMs]);

  // Poll lightweight file stat every 5s (and on window focus) so newly saved Xodo marks reflect live without flicker
  useEffect(() => {
    if (viewMode !== 'pdf' || !trackerState?.active) return;
    const api = window.correctorAPI;
    if (!api?.checkTrackerPdfFreshness) return;

    let cancelled = false;
    const checkFresh = async () => {
      const targetPath = studentPdfPath || activePdfSourceRef.current;
      if (!targetPath) return;
      try {
        const fresh = await api.checkTrackerPdfFreshness?.({ sourcePdfPath: targetPath });
        if (cancelled || !fresh?.ok) return;
        const current = pdfPageData;
        if (current && (fresh.mtimeMs !== current.mtimeMs || fresh.size !== current.size)) {
          for (const [k, v] of [...pdfCacheRef.current.entries()]) {
            if (v.mtimeMs !== fresh.mtimeMs || v.size !== fresh.size) {
              pdfCacheRef.current.delete(k);
            }
          }
          void fetchStudentPdfPage(displayedPage, true);
        }
      } catch { /* ignore */ }
    };

    void checkFresh();
    const timer = window.setInterval(() => {
      void checkFresh();
    }, 5000);
    const onFocus = () => {
      void checkFresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [viewMode, trackerState?.active, studentPdfPath, pdfPageData, displayedPage, fetchStudentPdfPage]);

  // Compute exact rendered object-contain rect for the student PDF image inside its container
  useLayoutEffect(() => {
    if (!isPdfDisplayActive || !pdfPageData) {
      setPdfImgRect(prev => (prev ? null : prev));
      return;
    }
    const container = pdfContainerRef.current;
    if (!container) return;

    const updateRect = () => {
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      if (cw < 40 || ch < 40 || !pdfPageData.width || !pdfPageData.height) return;
      const scale = Math.min(cw / pdfPageData.width, ch / pdfPageData.height);
      const w = Math.max(1, Math.round(pdfPageData.width * scale));
      const h = Math.max(1, Math.round(pdfPageData.height * scale));
      const left = Math.round((cw - w) / 2);
      const top = Math.round((ch - h) / 2);
      setPdfImgRect(prev => {
        if (
          prev &&
          Math.abs(prev.left - left) < 1 &&
          Math.abs(prev.top - top) < 1 &&
          Math.abs(prev.width - w) < 1 &&
          Math.abs(prev.height - h) < 1
        ) {
          return prev;
        }
        return { left, top, width: w, height: h };
      });
    };

    updateRect();
    const ro = new ResizeObserver(updateRect);
    ro.observe(container);
    return () => ro.disconnect();
  }, [isPdfDisplayActive, pdfPageData]);

  // Compute tight natural line sizing constrained by BOTH width and vertical height
  useLayoutEffect(() => {
    const host = measureHostRef.current;
    if (!host || mushafLines.length === 0 || boxWidth < 80) return;

    let bannerOverheadPx = 0;
    surahStartByLine.forEach((list) => {
      for (const sId of list) {
        bannerOverheadPx += (sId !== 1 && sId !== 9) ? 58 : 30;
      }
    });

    const availW = Math.max(200, boxWidth - 14);
    const availH = Math.max(240, boxHeight - 20 - bannerOverheadPx);
    const maxSlotH = availH / Math.max(1, mushafLines.length);
    const maxFontByHeight = Math.max(13, Math.floor(maxSlotH / 1.54));
    const baseFontPx = Math.round(Math.max(14, Math.min(48, availW * 0.058, maxFontByHeight)));
    const nextMap: Record<number, LineLayoutInfo> = {};

    host.style.fontFamily = MUSHAF_FONT_FAMILY;
    host.style.fontFeatureSettings = '"liga" 1, "calt" 1';

    for (const ln of mushafLines) {
      const tokens = ln.items.map(it =>
        it.kind === 'end' ? toHindiDigits(it.e ?? it.a) : formatUthmaniForKfgqpc(it.t || '')
      );
      host.style.fontSize = `${baseFontPx}px`;
      host.textContent = tokens.join(' ');
      const natW = host.getBoundingClientRect().width;

      if (displayedPage <= 2 || ln.items.length <= 3) {
        const fit = natW > availW ? Math.max(12, baseFontPx * (availW / natW) * 0.98) : baseFontPx;
        nextMap[ln.l] = { fontSize: Math.floor(fit), mode: 'center' };
      } else if (natW > availW) {
        const shrunk = Math.max(12, baseFontPx * (availW / natW) * 0.985);
        nextMap[ln.l] = { fontSize: Math.floor(shrunk), mode: 'justify' };
      } else if (natW >= availW * 0.72) {
        nextMap[ln.l] = { fontSize: baseFontPx, mode: 'justify' };
      } else if (natW >= availW * 0.56) {
        const bumped = Math.min(maxFontByHeight, baseFontPx * 1.13, baseFontPx * ((availW * 0.92) / Math.max(1, natW)));
        nextMap[ln.l] = {
          fontSize: Math.round(bumped),
          mode: natW * (bumped / baseFontPx) >= availW * 0.74 ? 'justify' : 'center',
        };
      } else {
        nextMap[ln.l] = { fontSize: baseFontPx, mode: 'center' };
      }
    }

    host.textContent = '';
    setLineLayouts(nextMap);
  }, [mushafLines, boxWidth, boxHeight, displayedPage, fontLoadedTick, surahStarts]);

  const surahNamesMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const s of surahs) m.set(s.id, s.name);
    return m;
  }, [surahs]);

  const surahStartByLine = useMemo(() => {
    const m = new Map<number, number[]>();
    for (const st of surahStarts) {
      const list = m.get(st.beforeLine) || [];
      list.push(st.s);
      m.set(st.beforeLine, list);
    }
    return m;
  }, [surahStarts]);

  const pos = trackerState?.position;
  const asr = trackerState?.asrStatus;
  const telemetry = trackerState?.telemetry;
  const isLocked = Boolean(pos?.locked);
  const currentSurah = mushafLines[0]?.items?.[0]?.s ?? pageAyahs[0]?.surah ?? pos?.surah ?? 1;
  const headerSurahName = surahNamesMap.get(currentSurah) || '';
  const headerJuzName = useMemo(() => getJuzNameForPage(displayedPage), [displayedPage]);
  const isLoadingModel = asr?.state === 'starting' || asr?.state === 'loading' || asr?.state === 'downloading';
  const isReady = asr?.state === 'ready';
  const isIntroSpecialPage = displayedPage <= 2;
  const isOffTrack = Boolean(isLocked && !isPeeking && pos?.offTrack);
  const canAcceptOffTrackJump = Boolean(isOffTrack && pos?.offTrackTargetIdx != null && pos.offTrackTargetIdx >= 0);
  const isResyncing = Boolean(!isOffTrack && !isPeeking && telemetry?.isResyncing);
  const waitingForSpeech = Boolean(!isOffTrack && !isPeeking && !isResyncing && telemetry?.waitingForSpeech);
  const offTrackPageNum = pos?.offTrackPage ?? telemetry?.offTrackPage ?? null;
  const lastHeardHint = telemetry?.lastHeardText ? `آخر ما سُمع: ${telemetry.lastHeardText}` : undefined;

  const acceptOffTrackJump = useCallback(() => {
    if (!canAcceptOffTrackJump || pos?.offTrackTargetIdx == null) return;
    cancelPeek(false);
    void window.correctorAPI?.trackerJumpToWord?.(pos.offTrackTargetIdx);
  }, [canAcceptOffTrackJump, pos?.offTrackTargetIdx, cancelPeek]);

  const triggerAutoDetect = useCallback(() => {
    cancelPeek(false);
    void window.correctorAPI?.trackerSetAuto?.();
    showToast('إعادة التتبع التلقائي', 950);
  }, [cancelPeek, showToast]);

  const triggerLocalSearch = useCallback(() => {
    const center = displayedPage || pos?.page || 1;
    const minP = Math.max(1, center - 1);
    const maxP = Math.min(604, center + 1);
    cancelPeek(false);
    setRedAckActive(false);
    if (redAckTimerRef.current !== null) {
      window.clearTimeout(redAckTimerRef.current);
    }
    window.requestAnimationFrame(() => {
      setRedAckActive(true);
    });
    redAckTimerRef.current = window.setTimeout(() => {
      redAckTimerRef.current = null;
      setRedAckActive(false);
    }, 700);
    void window.correctorAPI?.trackerSearchLocal?.(center);
    showToast(`بحث قريب ص ${toHindiDigits(minP)}–${toHindiDigits(maxP)}`, 1200);
  }, [displayedPage, pos?.page, cancelPeek, showToast]);

  const cancelRedLongPress = useCallback(() => {
    if (redPressTimerRef.current !== null) {
      window.clearTimeout(redPressTimerRef.current);
      redPressTimerRef.current = null;
    }
    redPressStartRef.current = null;
  }, []);

  const startRedLongPress = useCallback((clientX: number, clientY: number) => {
    if (!isOffTrack) return;
    cancelRedLongPress();
    redLongPressFiredRef.current = false;
    redPressStartRef.current = { x: clientX, y: clientY };
    redPressTimerRef.current = window.setTimeout(() => {
      redPressTimerRef.current = null;
      redPressStartRef.current = null;
      redLongPressFiredRef.current = true;
      triggerLocalSearch();
    }, 380);
  }, [isOffTrack, cancelRedLongPress, triggerLocalSearch]);

  const moveRedLongPress = useCallback((clientX: number, clientY: number) => {
    const start = redPressStartRef.current;
    if (!start) return;
    if (Math.hypot(clientX - start.x, clientY - start.y) > 10) {
      cancelRedLongPress();
    }
  }, [cancelRedLongPress]);

  useEffect(() => () => {
    cancelRedLongPress();
    if (redAckTimerRef.current !== null) {
      window.clearTimeout(redAckTimerRef.current);
      redAckTimerRef.current = null;
    }
  }, [cancelRedLongPress]);

  // Map active cursor word -> entire active line number so transition glides line-by-line
  const activeLineNumber = useMemo(() => {
    if (!isLocked || isPeeking || !pos || pos.page !== displayedPage || mushafLines.length === 0) {
      return null;
    }
    for (const ln of mushafLines) {
      for (const it of ln.items) {
        if (it.kind === 'word' && it.flatIdx === pos.cursorIdx) {
          return ln.l;
        }
      }
    }
    let bestLine: number | null = null;
    let bestDist = Infinity;
    for (const ln of mushafLines) {
      for (const it of ln.items) {
        if (it.kind === 'word' && it.s === pos.surah && it.a === pos.ayah) {
          const dist = it.flatIdx != null ? Math.abs(it.flatIdx - pos.cursorIdx) : 999999;
          if (dist < bestDist) {
            bestDist = dist;
            bestLine = ln.l;
          }
        }
      }
    }
    if (bestLine !== null) return bestLine;
    for (const ln of mushafLines) {
      for (const it of ln.items) {
        if (it.kind === 'word' && it.flatIdx != null) {
          const dist = Math.abs(it.flatIdx - pos.cursorIdx);
          if (dist < bestDist) {
            bestDist = dist;
            bestLine = ln.l;
          }
        }
      }
    }
    return bestLine;
  }, [isLocked, isPeeking, pos, displayedPage, mushafLines]);

  const activeLineIdx = useMemo(
    () => (activeLineNumber !== null ? mushafLines.findIndex(l => l.l === activeLineNumber) : -1),
    [activeLineNumber, mushafLines]
  );

  const isNearPageEnd = activeLineIdx >= 0 && mushafLines.length > 0 && activeLineIdx >= mushafLines.length - 3;
  const dragRegionClass = !isClickThrough ? 'hud-drag' : 'hud-no-drag';
  xodoTargetPageRef.current = isPeeking ? displayedPage : (pos?.page || displayedPage);

  const pdfBand = useMemo(() => {
    if (
      !isPdfDisplayActive ||
      !pdfPageData ||
      !pdfImgRect ||
      !isLocked ||
      isPeeking ||
      !pos
    ) {
      return { visible: false, bandTop: 0, bandHeight: 36 };
    }
    const heightMultiplier = pageOpacity < 0.5 ? 10 : 5;

    // For 620-page Mushaf PDFs, use the exact banner-aware & Basmalah-aware verse Y-coordinate
    // so the spotlight never lands on Surah banners or drifts on multi-Surah Juz Amma pages.
    if (
      pdfPageData.layoutKind === 'mushaf620' &&
      pos.mushaf620Page === displayedPage &&
      typeof pos.mushaf620YFrac === 'number' &&
      Number.isFinite(pos.mushaf620YFrac)
    ) {
      const { topFrac, botFrac, count } = getPdfLineGridSpec('mushaf620', displayedPage);
      const lineH = Math.max(14, ((botFrac - topFrac) / Math.max(1, count)) * pdfImgRect.height);
      const centerY = pos.mushaf620YFrac * pdfImgRect.height;
      const bandHeight = Math.round(lineH * heightMultiplier);
      const bandTop = Math.round(centerY - bandHeight / 2);
      return { visible: true, bandTop, bandHeight };
    }

    if (pos.page !== displayedPage || activeLineNumber === null) {
      return { visible: false, bandTop: 0, bandHeight: 36 };
    }
    const band = computePdfLineBand(
      pdfPageData.layoutKind,
      displayedPage,
      activeLineNumber,
      pdfImgRect.height,
      heightMultiplier
    );
    return {
      visible: true,
      bandTop: band.bandTop,
      bandHeight: band.bandHeight,
    };
  }, [isPdfDisplayActive, pdfPageData, pdfImgRect, isLocked, isPeeking, pos, displayedPage, activeLineNumber, pageOpacity]);

  const handlePdfStageClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (drawModeRef.current) {
      ev.stopPropagation();
      return;
    }
    if (redLongPressFiredRef.current) {
      redLongPressFiredRef.current = false;
      ev.stopPropagation();
      return;
    }
    if (!pdfImgRect || !pdfPageData) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const clickX = ev.clientX - rect.left;
    const clickY = ev.clientY - rect.top;

    if (mushafLines.length === 0) return;
    const relY = clickY / Math.max(1, rect.height);
    const relX = clickX / Math.max(1, rect.width);
    const { topFrac, botFrac, startL, count } = getPdfLineGridSpec(pdfPageData.layoutKind, displayedPage);
    const lineFracH = (botFrac - topFrac) / Math.max(1, count);
    const approxSlot = Math.max(0, Math.min(count - 1, Math.floor((relY - topFrac) / Math.max(0.01, lineFracH))));
    const targetLineNum = startL + approxSlot;

    let chosenLine = mushafLines[0];
    let bestLineDist = Infinity;
    for (const ln of mushafLines) {
      const d = Math.abs(ln.l - targetLineNum);
      if (d < bestLineDist) {
        bestLineDist = d;
        chosenLine = ln;
      }
    }
    const wordItems = chosenLine.items.filter(it => it.kind === 'word' && (it.flatIdx ?? -1) >= 0);
    if (wordItems.length === 0) return;

    const leftMargin = 0.09;
    const rightMargin = 0.91;
    const rtlFrac = Math.max(0, Math.min(0.999, (rightMargin - relX) / (rightMargin - leftMargin)));
    const wordPos = Math.min(wordItems.length - 1, Math.floor(rtlFrac * wordItems.length));
    const flatIdx = wordItems[wordPos]?.flatIdx ?? -1;
    if (flatIdx >= 0) {
      cancelPeek(false);
      void window.correctorAPI?.trackerJumpToWord?.(flatIdx);
    }
  }, [pdfImgRect, pdfPageData, mushafLines, displayedPage, cancelPeek]);

  // Smoothly update floating 3-line 4-sided feathered spotlight centered on activeLineNumber
  useLayoutEffect(() => {
    if (activeLineNumber === null) {
      setBandRect(prev => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    let rafId: number | null = null;
    const measure = () => {
      const rowEl = lineRowRefs.current[activeLineNumber];
      if (!rowEl) return;
      if (rowEl.offsetHeight === 0) {
        rafId = window.requestAnimationFrame(measure);
        return;
      }
      const lineH = Math.max(24, rowEl.offsetHeight);
      setBandRect({
        top: rowEl.offsetTop - Math.round(lineH * 1.18),
        height: Math.round(lineH * 3.35),
        visible: true,
      });
      rowEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    };
    measure();
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [activeLineNumber, lineLayouts, boxWidth, boxHeight, mushafLines, displayedPage, fontLoadedTick]);

  const startCornerResize = useCallback((corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right', ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    const targetEl = ev.currentTarget;
    try { targetEl.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    let rafId: number | null = null;
    let ended = false;

    void window.correctorAPI?.trackerResizeStart?.({ corner });

    const flush = () => {
      rafId = null;
      if (!ended) {
        window.correctorAPI?.trackerResizeMove?.();
      }
    };

    const onMove = () => {
      if (ended) return;
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flush);
      }
    };

    const onUp = () => {
      if (ended) return;
      ended = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      try { targetEl.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      void window.correctorAPI?.trackerResizeEnd?.();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, []);

  const activeSearchHit = useMemo(() => {
    if (!showSearchBar || activeSearchIdx < 0 || activeSearchIdx >= searchResults.length) return null;
    const hit = searchResults[activeSearchIdx];
    return hit && hit.page === displayedPage ? hit : null;
  }, [showSearchBar, activeSearchIdx, searchResults, displayedPage]);

  const pdfSearchHighlightBand = useMemo(() => {
    if (!isPdfDisplayActive || !pdfPageData || !pdfImgRect || !activeSearchHit || !activeSearchHit.line) {
      return null;
    }
    return computePdfLineBand(
      pdfPageData.layoutKind,
      displayedPage,
      activeSearchHit.line,
      pdfImgRect.height,
      1.35
    );
  }, [isPdfDisplayActive, pdfPageData, pdfImgRect, activeSearchHit, displayedPage]);

  const statusDotClass = isOffTrack
    ? 'bg-rose-600 shadow-[0_0_10px_rgba(225,29,72,0.85)]'
    : isResyncing
      ? 'bg-amber-500 animate-pulse shadow-[0_0_8px_rgba(245,158,11,0.75)]'
      : waitingForSpeech
        ? 'bg-amber-600/80'
        : isReady
          ? 'bg-emerald-600 shadow-[0_0_8px_rgba(5,150,105,0.75)]'
          : isLoadingModel
            ? 'bg-amber-500 animate-pulse'
            : 'bg-rose-600';

  const chromeOpacity = Math.min(1, pageOpacity + 0.08);

  const commitFooterPageEdit = () => {
    const p = parseLocalizedPageNumber(pageInput);
    setEditingPage(false);
    if (Number.isInteger(p) && p >= 1 && p <= 604) {
      if (p !== displayedPage) {
        peekPage(p);
      }
    } else {
      setPageInput(String(displayedPage));
    }
  };

  return (
    <div className={`${dragRegionClass} w-full h-full p-1`}>
      <div className="relative w-full h-full rounded-2xl text-[#1B150E] flex flex-col overflow-hidden">
        {/* Subtle Summon Pulse Glow on Window Reveal */}
        {summonFlashTick > 0 && (
          <div
            key={`summon_${summonFlashTick}`}
            aria-hidden
            className="tracker-summon-flash pointer-events-none absolute inset-0 rounded-2xl z-40"
          />
        )}

        {/* Layer 1: Background Parchment & Frame (controlled cleanly by pageOpacity) */}
        <div
          aria-hidden
          style={{
            opacity: pageOpacity,
            transition: 'opacity 320ms ease',
            background: 'linear-gradient(180deg, #FBF5E6 0%, #F5EAD0 100%)',
            boxShadow: '0 18px 40px -12px rgba(27, 21, 14, 0.45)',
          }}
          className="pointer-events-none absolute inset-0 rounded-2xl border border-[#B89452]/75"
        />

        {/* Hidden single-line DOM measurer */}
        <div
          ref={measureHostRef}
          aria-hidden
          className="fixed left-[-9999px] top-[-9999px] pointer-events-none opacity-0 whitespace-nowrap"
        />

        {/* Opacity level quick pill feedback on Numpad press */}
        {opacityToast && (
          <div
            style={{ fontFamily: DIGITS_FONT_FAMILY }}
            className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-30 px-2.5 py-0.5 rounded-full bg-[#3B2A10]/90 text-[#FBF5E6] text-xs font-bold shadow-md"
          >
            {opacityToast}
          </div>
        )}

        {/* Layer 2: Interactive Foreground */}
        <div className="relative z-10 flex-1 min-h-0 flex flex-col">
          {/* Single Unified Top Control & Title Bar */}
          <div
            dir="rtl"
            style={{ opacity: chromeOpacity, transition: 'opacity 280ms ease' }}
            className={`${dragRegionClass} hover:!opacity-100 shrink-0 h-14 px-6 bg-gradient-to-b from-[#EAD9B1]/95 to-[#EFE2C1]/92 border-b border-[#B89452]/45 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 ${
              isClickThrough ? 'cursor-default' : 'cursor-grab'
            }`}
          >
            {/* Right Group: Live Status + Surah Picker */}
            <div className="flex items-center justify-start gap-1.5 min-w-0">
              <button
                type="button"
                onPointerDown={(e) => {
                  if (e.button === 0 && isOffTrack) {
                    startRedLongPress(e.clientX, e.clientY);
                  }
                }}
                onPointerMove={(e) => moveRedLongPress(e.clientX, e.clientY)}
                onPointerUp={cancelRedLongPress}
                onPointerCancel={cancelRedLongPress}
                onClick={(e) => {
                  if (redLongPressFiredRef.current) {
                    redLongPressFiredRef.current = false;
                    e.stopPropagation();
                    return;
                  }
                  if (canAcceptOffTrackJump) {
                    acceptOffTrackJump();
                  } else {
                    triggerAutoDetect();
                  }
                }}
                title={
                  isOffTrack
                    ? `ضغطة: الانتقال إلى موضع الطالب • ضغطة مطوّلة: بحث قريب ص ${toHindiDigits(Math.max(1, displayedPage - 1))}–${toHindiDigits(Math.min(604, displayedPage + 1))}${lastHeardHint ? `\n${lastHeardHint}` : ''}`
                    : (lastHeardHint ? `انقر لإعادة التتبع التلقائي\n${lastHeardHint}` : 'انقر لإعادة التتبع التلقائي')
                }
                className="hud-no-drag flex items-center gap-1.5 shrink-0 cursor-pointer group"
              >
                <span className={`w-2 h-2 rounded-full shrink-0 transition-transform duration-200 group-hover:scale-125 ${statusDotClass}`} />
                {isLoadingModel && (
                  <span className="flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-[#7C5613] border border-amber-600/30 shrink-0">
                    <Loader2 size={10} className="animate-spin" />
                    <span>{asr?.state === 'downloading' ? 'تحميل' : 'تجهيز'}</span>
                  </span>
                )}
                {!isLoadingModel && isOffTrack && (
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-600/15 group-hover:bg-rose-600/25 text-rose-800 border border-rose-600/35 shrink-0 whitespace-nowrap transition-all ${
                      redAckActive ? 'ring-2 ring-rose-500/75 scale-105' : ''
                    }`}
                  >
                    {pos?.localSearchRange
                      ? `بحث قريب ص ${toHindiDigits(pos.localSearchRange.minPage)}–${toHindiDigits(pos.localSearchRange.maxPage)}`
                      : offTrackPageNum
                        ? `خارج المسار — ص ${toHindiDigits(offTrackPageNum)}`
                        : 'خارج المسار'}
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && pos?.localSearchRange && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 group-hover:bg-amber-500/30 text-[#7C5613] border border-amber-600/35 animate-pulse shrink-0 whitespace-nowrap transition-colors">
                    {`بحث قريب ص ${toHindiDigits(pos.localSearchRange.minPage)}–${toHindiDigits(pos.localSearchRange.maxPage)}`}
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && !pos?.localSearchRange && isPeeking && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 group-hover:bg-amber-500/30 text-[#7C5613] border border-amber-600/30 shrink-0 whitespace-nowrap transition-colors">
                    تصفح
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && !pos?.localSearchRange && !isPeeking && isLocked && activeLineNumber !== null && isResyncing && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 group-hover:bg-amber-500/30 text-[#7C5613] border border-amber-600/35 animate-pulse shrink-0 whitespace-nowrap transition-colors">
                    يعيد المزامنة...
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && !pos?.localSearchRange && !isPeeking && isLocked && activeLineNumber !== null && !isResyncing && waitingForSpeech && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 group-hover:bg-amber-500/25 text-[#7C5613] border border-amber-600/25 shrink-0 whitespace-nowrap transition-colors">
                    بانتظار الصوت
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && !pos?.localSearchRange && !isPeeking && isLocked && activeLineNumber !== null && !isResyncing && !waitingForSpeech && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-700/15 group-hover:bg-emerald-700/25 text-emerald-900 border border-emerald-700/30 shrink-0 transition-colors">
                    يتتبع
                  </span>
                )}
                {!isLoadingModel && !isOffTrack && isReady && !pos?.localSearchRange && !isPeeking && (!isLocked || activeLineNumber === null) && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-700/15 group-hover:bg-emerald-700/25 text-emerald-900 border border-emerald-700/30 animate-pulse shrink-0 whitespace-nowrap transition-colors">
                    جاري الاستماع...
                  </span>
                )}
              </button>

              <select
                value={currentSurah}
                onChange={(e) => {
                  cancelPeek(false);
                  const sId = Number(e.target.value);
                  void window.correctorAPI?.trackerSetSurah?.(sId);
                }}
                className="hud-no-drag min-w-[78px] max-w-[140px] shrink bg-[#FDF9EE] hover:bg-white text-[11px] font-bold text-[#3B2A10] rounded-lg py-1 px-2 truncate cursor-pointer focus:outline-none border border-[#B89452]/55"
              >
                {surahs.map(s => (
                  <option key={s.id} value={s.id} className="bg-[#FBF5E6] text-[#1B150E]">
                    {s.id}. {s.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Dead-Center Window Title in Acme Font (no green dot) */}
            <div
              title={trackerStudentTitle?.tooltip}
              className="pointer-events-none px-2 text-center min-w-0"
            >
              {trackerStudentTitle && (
                <span
                  dir="auto"
                  style={{ fontFamily: TITLE_ACME_FONT_FAMILY }}
                  className="block text-[18px] font-normal tracking-[0.03em] text-[#2F1E06] truncate leading-none drop-shadow-[0_1px_0_rgba(255,255,255,0.65)]"
                >
                  {trackerStudentTitle.label}
                </span>
              )}
            </div>

            {/* Left Group: Action Controls (only buttons block drag; empty gap stays draggable) */}
            <div className="flex items-center justify-end gap-1 min-w-0">
              {totalPendingChanges > 0 && (
                <button
                  type="button"
                  disabled={savingAnnots}
                  onClick={() => { void savePendingAnnots(); }}
                  title="حفظ كل التعديلات (Ctrl+W للحفظ • Ctrl+S مطوّلاً للحفظ وإعادة فتح Xodo)"
                  className="hud-no-drag h-7 px-2.5 rounded-lg text-[11px] font-bold inline-flex items-center justify-center gap-1.5 leading-none bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white border-0 outline-none ring-0 focus:outline-none focus:ring-0 shadow-sm transition-colors shrink-0 cursor-pointer"
                >
                  {savingAnnots ? <Loader2 size={12} className="animate-spin shrink-0" /> : <Save size={12} className="shrink-0" />}
                  <span className="leading-none translate-y-[0.5px]">حفظ</span>
                  <span className="inline-flex items-center leading-none font-normal">
                    <span className="leading-none -translate-y-[1px]">(</span>
                    <span className="px-1 leading-none translate-y-[0.5px]">{toHindiDigits(totalPendingChanges)}</span>
                    <span className="leading-none -translate-y-[1px]">)</span>
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const next = viewMode === 'pdf' ? 'digital' : 'pdf';
                  setViewMode(next);
                  showToast(next === 'pdf' ? 'عرض مصحف الطالب بالعلامات' : 'عرض المصحف الرقمي', 1100);
                }}
                title={viewMode === 'pdf' ? 'التبديل للمصحف الرقمي' : 'عرض مصحف الطالب بالعلامات والمربعات'}
                className={`hud-no-drag p-1.5 rounded-lg border transition-colors shrink-0 ${
                  isPdfDisplayActive
                    ? 'bg-emerald-700/15 hover:bg-emerald-700/25 border-emerald-700/40 text-emerald-900'
                    : 'bg-[#FDF9EE]/80 hover:bg-white border-[#B89452]/45 text-[#7C5613]'
                }`}
              >
                {viewMode === 'pdf' ? <FileText size={13} /> : <BookOpen size={13} />}
              </button>

              {isClickThrough ? (
                <button
                  type="button"
                  onPointerEnter={() => window.correctorAPI?.trackerTempMouseCapture?.(true)}
                  onPointerLeave={() => {
                    if (isClickThrough) window.correctorAPI?.trackerTempMouseCapture?.(false);
                  }}
                  onClick={() => {
                    void window.correctorAPI?.trackerSetClickThrough?.(false);
                    setInteractiveOverride(true);
                    setExplicitClickThrough(false);
                    showToast('وضع التحكم الكامل', 1000);
                  }}
                  title="وضع الرؤية فقط مفعّل — اضغط للعودة للتحكم الطبيعي"
                  className="hud-no-drag flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-600/90 hover:bg-amber-700 text-white text-[10px] font-bold border border-amber-700 shadow-sm transition-colors shrink-0 cursor-pointer"
                >
                  <MousePointerClick size={12} />
                  <span>طبيعي</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void window.correctorAPI?.trackerSetClickThrough?.(true);
                    setInteractiveOverride(false);
                    setExplicitClickThrough(pageOpacity >= 0.99);
                    showToast('وضع الرؤية فقط', 1000);
                  }}
                  title="وضع الرؤية فقط (الضغط يمر للبرنامج أسفله)"
                  className="hud-no-drag p-1.5 rounded-lg bg-[#FDF9EE]/80 hover:bg-white border border-[#B89452]/45 text-[#5C4520] transition-colors shrink-0"
                >
                  <Eye size={13} />
                </button>
              )}
            </div>
          </div>

          {/* Authentic Student PDF Mushaf (with highlights/boxes/notes) OR 15-Line Digital Uthmani Mushaf */}
          <div dir="rtl" className={`${dragRegionClass} relative flex-1 min-h-0 ${isPdfDisplayActive ? 'px-1.5 py-1' : 'px-2.5 py-2'} flex flex-col`}>
            {/* Xodo-Style Search Bar & Results Drawer (toggle via Ctrl+F) */}
            {showSearchBar && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="hud-no-drag absolute top-1.5 left-4 z-30 w-[min(370px,calc(100%-32px))] rounded-xl bg-[#FAF1DA]/96 backdrop-blur-md border border-[#B89452]/70 shadow-2xl overflow-hidden flex flex-col"
              >
                <div className="px-2.5 py-1.5 bg-[#EFE2C1]/95 flex items-center gap-1.5">
                  <Search size={14} className="text-[#8A6520] shrink-0" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (searchResults.length > 0) {
                          navigateToSearchHit(e.shiftKey ? activeSearchIdx - 1 : activeSearchIdx + 1);
                        }
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        closeSearchBar();
                      }
                    }}
                    placeholder="ابحث عن آية أو كلمة أو رقم صفحة..."
                    className="flex-1 min-w-0 bg-[#FDF9EE]/90 border border-[#B89452]/45 rounded-lg px-2 py-1 text-xs font-medium text-[#1B150E] placeholder:text-[#8A6520]/60 focus:outline-none focus:border-[#8A6520]"
                  />
                  {searchLoading ? (
                    <Loader2 size={13} className="animate-spin text-[#8A6520] shrink-0" />
                  ) : searchQuery.trim() ? (
                    <span
                      style={{ fontFamily: DIGITS_FONT_FAMILY }}
                      className="text-[11px] font-bold text-[#5C4520] tabular-nums px-1 shrink-0"
                    >
                      {searchResults.length > 0 ? `${activeSearchIdx + 1} / ${searchResults.length}` : '0'}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    disabled={searchResults.length === 0}
                    onClick={() => navigateToSearchHit(activeSearchIdx - 1)}
                    title="النتيجة السابقة (Shift+Enter)"
                    className="p-1 rounded-md hover:bg-[#B89452]/20 disabled:opacity-35 text-[#5C4520] transition-colors shrink-0"
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    disabled={searchResults.length === 0}
                    onClick={() => navigateToSearchHit(activeSearchIdx + 1)}
                    title="النتيجة التالية (Enter)"
                    className="p-1 rounded-md hover:bg-[#B89452]/20 disabled:opacity-35 text-[#5C4520] transition-colors shrink-0"
                  >
                    <ChevronDown size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={closeSearchBar}
                    title="إغلاق (Esc)"
                    className="p-1 rounded-md hover:bg-[#B89452]/20 text-[#5C4520] hover:text-[#1B150E] transition-colors shrink-0"
                  >
                    <X size={13} />
                  </button>
                </div>

                {searchQuery.trim() && !searchLoading && (
                  <div className="max-h-56 overflow-y-auto hud-scroll border-t border-[#B89452]/35 divide-y divide-[#B89452]/15">
                    {searchResults.length === 0 ? (
                      <div className="py-4 px-3 text-center text-xs text-[#6B4A14]">
                        لا توجد نتائج مطابقة
                      </div>
                    ) : (
                      searchResults.map((hit, idx) => {
                        const isSelected = idx === activeSearchIdx;
                        return (
                          <button
                            key={`qh_${hit.flatIdx}_${idx}`}
                            type="button"
                            onClick={() => navigateToSearchHit(idx)}
                            className={`w-full text-right px-3 py-1.5 flex items-center justify-between gap-2 transition-colors ${
                              isSelected
                                ? 'bg-amber-500/20 text-[#1B150E]'
                                : 'hover:bg-[#EFE2C1]/70 text-[#2F1E06]'
                            }`}
                          >
                            <span
                              style={{ fontFamily: MUSHAF_FONT_FAMILY }}
                              className="text-sm leading-snug truncate flex-1 min-w-0"
                            >
                              {hit.snippetTokens.map((tok, tIdx) => (
                                <span
                                  key={`qt_${idx}_${tIdx}`}
                                  className={tok.isMatch ? 'bg-amber-300/70 rounded px-0.5 font-bold text-[#1B150E]' : undefined}
                                >
                                  {formatUthmaniForKfgqpc(tok.text)}{' '}
                                </span>
                              ))}
                            </span>
                            <span
                              style={{ fontFamily: DIGITS_FONT_FAMILY }}
                              className="shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#B89452]/18 text-[#5C4520] tabular-nums whitespace-nowrap"
                            >
                              {`${hit.surahName} (${hit.ayah}) • ص ${hit.page}`}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Xodo-Style Bookmarks Sidebar Drawer (toggle via 'A' key) */}
            {showBookmarksSidebar && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="hud-no-drag absolute inset-y-1 left-1 z-30 w-60 sm:w-64 rounded-xl bg-[#FAF1DA]/96 backdrop-blur-md border border-[#B89452]/65 shadow-2xl flex flex-col overflow-hidden"
              >
                <div className="shrink-0 px-3 py-2 bg-[#EFE2C1]/95 border-b border-[#B89452]/45 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[#3B2A10] min-w-0">
                    <Bookmark size={14} className="text-[#8A6520] shrink-0" />
                    <span className="text-xs font-bold truncate">العلامات المرجعية</span>
                    {!bookmarksLoading && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-[#B89452]/20 text-[#6B4A14] tabular-nums">
                        {bookmarks.length}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowBookmarksSidebar(false)}
                    title="إغلاق (Esc)"
                    className="p-1 rounded-md hover:bg-[#B89452]/20 text-[#5C4520] hover:text-[#1B150E] transition-colors shrink-0"
                  >
                    <X size={13} />
                  </button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto hud-scroll p-2 space-y-1">
                  {bookmarksLoading ? (
                    <div className="h-32 flex flex-col items-center justify-center gap-2 text-[#6B4A14] text-xs">
                      <Loader2 size={18} className="animate-spin text-[#8A6520]" />
                      <span>جاري قراءة العلامات...</span>
                    </div>
                  ) : bookmarks.length === 0 ? (
                    <div className="h-36 px-3 flex flex-col items-center justify-center text-center gap-1.5 text-[#6B4A14]">
                      <Bookmark size={22} className="text-[#8A6520]/60" />
                      <span className="text-xs font-bold">لا توجد علامات مرجعية</span>
                      <span className="text-[11px] opacity-75">أضف علامات في Xodo واحفظ الملف لتظهر هنا</span>
                    </div>
                  ) : (
                    bookmarks.map((bm, idx) => {
                      const rawTitle = bm.title.trim();
                      const cleanTitle = rawTitle.replace(/^[ـ\s\-_=]+|[ـ\s\-_=]+$/g, '').trim();
                      const isBlankBookmark = rawTitle.length === 0;
                      const isSectionHeader = !isBlankBookmark && (/^ـ{3,}/.test(rawTitle) || /الحفظ|المراجعة|الجديد|القراءة|التلاوة|التسميع|التجويد|الورد/.test(cleanTitle));
                      const displayLabel = isBlankBookmark ? '' : (cleanTitle || rawTitle);
                      const isCurrent = !isBlankBookmark && !isSectionHeader && bm.stdPage != null && bm.stdPage === displayedPage;
                      const isUpdating = updatingBookmarkIdx === idx;
                      const isEditingTitle = editingBookmarkIdx === idx;
                      const isAlreadyHere = bm.stdPage != null && bm.stdPage === displayedPage;
                      const handleUpdateBookmark = (e: React.MouseEvent<HTMLButtonElement>) => {
                        e.stopPropagation();
                        if (savingAnnots || isAlreadyHere) return;
                        const targetStd = displayedPage;
                        const renamed = previewRenameDefaultPageTitle(bm.title, targetStd);
                        const origTitle = pendingBookmarkUpdates.find(u => u.outlineIndex === idx)?.expectedTitle ?? bm.title;
                        setPendingBookmarkUpdates((prev) => {
                          const existing = prev.find(u => u.outlineIndex === idx);
                          const merged: PendingBookmarkUpdate = {
                            outlineIndex: idx,
                            expectedTitle: existing?.expectedTitle ?? origTitle,
                            targetStdPage: targetStd,
                            ...(existing?.newTitle !== undefined ? { newTitle: existing.newTitle } : {}),
                          };
                          return [...prev.filter(u => u.outlineIndex !== idx), merged];
                        });
                        setBookmarks((prev) => prev.map((item, i) => (
                          i === idx
                            ? { ...item, title: renamed.changed ? renamed.title : item.title, stdPage: targetStd }
                            : item
                        )));
                        const nameNote = renamed.changed ? ` (${renamed.title})` : '';
                        showToast(`اتعدّلت العلامة مؤقتًا لص ${toHindiDigits(targetStd)}${nameNote} — اضغط Ctrl+S للحفظ`, 1900);
                      };
                      const handleCommitRename = () => {
                        const nextTitle = editingBookmarkTitle.trim();
                        setEditingBookmarkIdx(null);
                        if (nextTitle === bm.title.trim()) return;
                        const origTitle = pendingBookmarkUpdates.find(u => u.outlineIndex === idx)?.expectedTitle ?? bm.title;
                        setPendingBookmarkUpdates((prev) => {
                          const existing = prev.find(u => u.outlineIndex === idx);
                          const merged: PendingBookmarkUpdate = {
                            outlineIndex: idx,
                            expectedTitle: existing?.expectedTitle ?? origTitle,
                            ...(existing?.targetStdPage !== undefined ? { targetStdPage: existing.targetStdPage } : {}),
                            newTitle: nextTitle,
                          };
                          return [...prev.filter(u => u.outlineIndex !== idx), merged];
                        });
                        setBookmarks((prev) => prev.map((item, i) => (
                          i === idx ? { ...item, title: nextTitle } : item
                        )));
                        showToast('اتغيّر الاسم مؤقتًا — اضغط Ctrl+S للحفظ', 1700);
                      };
                      return (
                        <div
                          key={`bm_${idx}_${bm.pdfPage ?? 'x'}`}
                          style={{ paddingRight: `${10 + Math.min(3, bm.depth) * 12}px` }}
                          className={`group/bm w-full rounded-lg pl-1.5 min-h-[28px] py-1 flex items-center justify-between gap-1 transition-colors ${
                            isBlankBookmark
                              ? 'hover:bg-[#EFE2C1]/45'
                              : isCurrent
                                ? 'bg-emerald-700/20 text-emerald-950 border border-emerald-700/40 font-bold'
                                : isSectionHeader
                                  ? 'bg-[#EFE2C1]/85 hover:bg-[#E7D3A3]/90 text-[#6B4A14] border-r-2 border-[#B89452] font-bold'
                                  : 'hover:bg-[#EFE2C1]/80 text-[#2F1E06]'
                          }`}
                        >
                          {isEditingTitle ? (
                            <input
                              type="text"
                              autoFocus
                              dir="auto"
                              value={editingBookmarkTitle}
                              onChange={(e) => setEditingBookmarkTitle(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleCommitRename();
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setEditingBookmarkIdx(null);
                                }
                              }}
                              onBlur={() => { void handleCommitRename(); }}
                              className="flex-1 min-w-0 bg-white border border-[#8A6520]/60 rounded px-1.5 py-0.5 text-xs text-[#2F1E06] focus:outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              disabled={!bm.stdPage}
                              onClick={() => {
                                if (!bm.stdPage) return;
                                cancelPeek(false);
                                setShowBookmarksSidebar(false);
                                void window.correctorAPI?.trackerPrimeBookmark?.(bm.stdPage);
                                const minP = Math.max(1, bm.stdPage - 1);
                                const maxP = Math.min(604, bm.stdPage + 1);
                                showToast(`علامة ص ${toHindiDigits(bm.stdPage)} (نطاق ${toHindiDigits(minP)}–${toHindiDigits(maxP)})`, 1200);
                              }}
                              className={`flex-1 min-w-0 text-right py-0.5 flex items-center justify-between gap-1.5 ${
                                !bm.stdPage ? 'opacity-50 cursor-default' : 'cursor-pointer'
                              }`}
                            >
                              <span dir="auto" className="text-xs truncate flex-1 min-w-0">
                                {displayLabel || '\u00A0'}
                              </span>
                              {!isBlankBookmark && !isSectionHeader && bm.stdPage != null && (
                                <span
                                  style={{ fontFamily: DIGITS_FONT_FAMILY }}
                                  className="shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#B89452]/18 text-[#5C4520] tabular-nums"
                                >
                                  {bm.stdPage}
                                </span>
                              )}
                            </button>
                          )}
                          {!isEditingTitle && (
                            <button
                              type="button"
                              disabled={updatingBookmarkIdx !== null}
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingBookmarkIdx(idx);
                                setEditingBookmarkTitle(bm.title);
                              }}
                              title="تغيير اسم العلامة"
                              className="shrink-0 w-5 h-6 rounded-md flex items-center justify-center opacity-0 group-hover/bm:opacity-80 hover:!opacity-100 hover:bg-[#B89452]/25 text-[#6B4A14] transition-all cursor-pointer"
                            >
                              <Pencil size={11} />
                            </button>
                          )}
                          {!isSectionHeader && (
                            <button
                              type="button"
                              disabled={updatingBookmarkIdx !== null || isAlreadyHere}
                              onClick={handleUpdateBookmark}
                              title={
                                isAlreadyHere
                                  ? 'مضبوطة على الصفحة الحالية'
                                  : `نقل العلامة إلى الصفحة الحالية (${toHindiDigits(displayedPage)})`
                              }
                              className={`shrink-0 w-6 h-6 rounded-md flex items-center justify-center transition-all ${
                                isUpdating
                                  ? 'opacity-100 bg-[#B89452]/20 text-[#6B4A14]'
                                  : isAlreadyHere
                                    ? 'opacity-70 text-emerald-700 cursor-default'
                                    : isBlankBookmark
                                      ? 'opacity-0 group-hover/bm:opacity-80 hover:!opacity-100 hover:bg-[#B89452]/25 text-[#6B4A14] cursor-pointer'
                                      : 'opacity-55 group-hover/bm:opacity-100 hover:bg-[#B89452]/25 text-[#6B4A14] cursor-pointer'
                              }`}
                            >
                              {isUpdating ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : isAlreadyHere ? (
                                <Check size={12} />
                              ) : (
                                <MapPin size={12} />
                              )}
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
            <div className="relative flex-1 min-h-0 rounded-xl p-1 flex flex-col">
              {/* Double Decorative Mushaf Frame (only shown in Digital mode; PDF has its own ornate frame) */}
              {!isPdfDisplayActive && (
                <div
                  aria-hidden
                  style={{ opacity: pageOpacity, transition: 'opacity 320ms ease' }}
                  className="pointer-events-none absolute inset-0 rounded-xl border-2 border-[#B89452]/65 bg-[#FDF9EE]/80 p-1 shadow-inner"
                >
                  <div className="w-full h-full rounded-lg border border-[#D1B47A]/65" />
                </div>
              )}

              <div className={`relative z-10 flex-1 min-h-0 flex flex-col overflow-hidden ${isPdfDisplayActive ? 'p-0' : 'px-3 py-2'}`}>
                {/* Top Mushaf Running Header (hidden in PDF mode because PDF renders its own header) */}
                {!isPdfDisplayActive && (
                  <div
                    style={{ opacity: chromeOpacity, transition: 'opacity 280ms ease' }}
                    className={`${dragRegionClass} ${isClickThrough ? 'cursor-default' : 'cursor-grab'} shrink-0 flex items-center justify-between text-[13px] font-bold text-[#7A591D] border-b border-[#D1B47A]/55 pb-1 mb-0.5`}
                  >
                    <span style={{ fontFamily: MUSHAF_FONT_FAMILY }}>سُورَةُ {headerSurahName}</span>
                    <span style={{ fontFamily: MUSHAF_FONT_FAMILY }}>الجُزْءُ {headerJuzName}</span>
                  </div>
                )}

                {viewMode === 'pdf' && !pdfPageData && !pdfInitialChecked ? (
                  <div className="flex-1 min-h-0" />
                ) : isPdfDisplayActive && pdfPageData ? (
                  <div
                    ref={pdfContainerRef}
                    className="hud-no-drag relative flex-1 min-h-0 w-full h-full overflow-hidden select-none"
                  >
                    {/* Floating Edit / Annotate Toolbar (toggle with 'D' key) */}
                    {drawMode && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="hud-no-drag absolute top-2 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1 px-2 py-1.5 rounded-xl bg-[#FAF1DA]/97 backdrop-blur-md border border-[#B89452]/70 shadow-xl text-[#2F1E06]"
                      >
                        <button
                          type="button"
                          onClick={() => setDrawTool('white-box')}
                          title="مربع أبيض للتغطية (ارسم واسحب بحرية)"
                          className={`h-7 px-2 rounded-lg text-[11px] font-bold flex items-center gap-1 border transition-colors cursor-pointer ${
                            drawTool === 'white-box'
                              ? 'bg-[#3B2A10] text-white border-[#3B2A10]'
                              : 'bg-[#FDF9EE] text-[#3B2A10] border-[#B89452]/40 hover:bg-white'
                          }`}
                        >
                          <Square size={12} className="fill-white text-[#6B4A14]" />
                          <span>مربع أبيض</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDrawTool('yellow-marker')}
                          title="ماركر أصفر"
                          className={`h-7 px-2 rounded-lg text-[11px] font-bold flex items-center gap-1 border transition-colors cursor-pointer ${
                            drawTool === 'yellow-marker'
                              ? 'bg-amber-400/90 text-[#2F1E06] border-amber-700/60'
                              : 'bg-[#FDF9EE] text-[#3B2A10] border-[#B89452]/40 hover:bg-white'
                          }`}
                        >
                          <span className="w-3 h-3 rounded-sm bg-yellow-300 border border-amber-600/60 shrink-0" />
                          <span>أصفر</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDrawTool('blue-marker')}
                          title="ماركر أزرق"
                          className={`h-7 px-2 rounded-lg text-[11px] font-bold flex items-center gap-1 border transition-colors cursor-pointer ${
                            drawTool === 'blue-marker'
                              ? 'bg-sky-400/90 text-[#0B2239] border-sky-700/60'
                              : 'bg-[#FDF9EE] text-[#3B2A10] border-[#B89452]/40 hover:bg-white'
                          }`}
                        >
                          <span className="w-3 h-3 rounded-sm bg-sky-400 border border-sky-700/60 shrink-0" />
                          <span>أزرق</span>
                        </button>
                        <button
                          type="button"
                          disabled={totalPendingChanges === 0 || savingAnnots}
                          onClick={() => { void savePendingAnnots(); }}
                          title="حفظ (Ctrl+W للحفظ • Ctrl+S مطوّلاً للحفظ وإعادة فتح Xodo)"
                          className="h-7 px-2.5 rounded-lg text-[11px] font-bold inline-flex items-center justify-center gap-1.5 leading-none bg-emerald-700 hover:bg-emerald-800 disabled:opacity-40 text-white border-0 outline-none ring-0 focus:outline-none focus:ring-0 transition-colors cursor-pointer"
                        >
                          {savingAnnots ? <Loader2 size={12} className="animate-spin shrink-0" /> : <Save size={12} className="shrink-0" />}
                          <span className="leading-none translate-y-[0.5px]">حفظ</span>
                          {totalPendingChanges > 0 && (
                            <span className="inline-flex items-center leading-none font-normal">
                              <span className="leading-none -translate-y-[1px]">(</span>
                              <span className="px-1 leading-none translate-y-[0.5px]">{toHindiDigits(totalPendingChanges)}</span>
                              <span className="leading-none -translate-y-[1px]">)</span>
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDrawMode(false);
                            setSelectedAnnotId(null);
                            setDraftAnnot(null);
                          }}
                          title="إغلاق وضع التعديل (D / Esc)"
                          className="h-7 w-7 rounded-lg flex items-center justify-center hover:bg-[#B89452]/20 text-[#5C4520] cursor-pointer"
                        >
                          <X size={13} />
                        </button>
                      </div>
                    )}

                    {pdfImgRect && (
                      <div
                        data-draw-stage="true"
                        onPointerDown={(ev) => {
                          if (drawMode) {
                            beginDrawCreate(ev);
                            return;
                          }
                          if (ev.button !== 0 || !isOffTrack || !pdfBand.visible) return;
                          const rect = ev.currentTarget.getBoundingClientRect();
                          const clickY = ev.clientY - rect.top;
                          if (clickY >= pdfBand.bandTop && clickY <= pdfBand.bandTop + pdfBand.bandHeight) {
                            startRedLongPress(ev.clientX, ev.clientY);
                          }
                        }}
                        onPointerMove={(ev) => {
                          if (drawMode) {
                            handleDrawPointerMove(ev);
                            return;
                          }
                          moveRedLongPress(ev.clientX, ev.clientY);
                        }}
                        onPointerUp={(ev) => {
                          if (drawMode) {
                            handleDrawPointerUp(ev);
                            return;
                          }
                          cancelRedLongPress();
                        }}
                        onPointerCancel={(ev) => {
                          if (drawMode) {
                            handleDrawPointerUp(ev);
                            return;
                          }
                          cancelRedLongPress();
                        }}
                        onClick={handlePdfStageClick}
                        title={
                          drawMode
                            ? 'اسحب للرسم • اسحب العلامة لنقلها • اسحب الحواف لتغيير حجمها'
                            : isOffTrack
                              ? 'ضغطة: الانتقال لموضع الطالب • ضغطة مطوّلة: بحث قريب (صفحة سابقة وتالية)'
                              : 'انقر على أي كلمة لتوجيه التتبع إليها (D لوضع التعديل)'
                        }
                        style={{
                          left: `${pdfImgRect.left}px`,
                          top: `${pdfImgRect.top}px`,
                          width: `${pdfImgRect.width}px`,
                          height: `${pdfImgRect.height}px`,
                        }}
                        className={`absolute rounded-lg overflow-hidden shadow-sm ${
                          drawMode ? 'cursor-crosshair ring-2 ring-[#B89452]/65' : 'cursor-pointer'
                        }`}
                      >
                        {/* Layer 1: Full student PDF page at user's chosen pageOpacity */}
                        <img
                          src={pdfPageData.imageDataUrl}
                          alt={`صفحة ${displayedPage}`}
                          draggable={false}
                          style={{
                            opacity: pageOpacity,
                            transition: 'opacity 320ms ease',
                          }}
                          className="w-full h-full block pointer-events-none"
                        />

                        {/* Layer 2: 100%-opacity feathered 3-line spotlight slice of the exact same PDF page */}
                        <div
                          aria-hidden
                          style={{
                            opacity: pdfBand.visible ? 1 : 0,
                            maskImage:
                              'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.45) 4%, rgba(0,0,0,0.9) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.9) 90%, rgba(0,0,0,0.45) 96%, rgba(0,0,0,0) 100%)',
                            WebkitMaskImage:
                              'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.45) 4%, rgba(0,0,0,0.9) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.9) 90%, rgba(0,0,0,0.45) 96%, rgba(0,0,0,0) 100%)',
                            transition: 'opacity 260ms ease',
                          }}
                          className="pointer-events-none absolute inset-0"
                        >
                          <img
                            src={pdfPageData.imageDataUrl}
                            alt=""
                            draggable={false}
                            style={{
                              maskImage:
                                'linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.18) 12%, rgba(0,0,0,0.55) 24%, rgba(0,0,0,0.92) 38%, rgba(0,0,0,1) 50%, rgba(0,0,0,0.92) 62%, rgba(0,0,0,0.55) 76%, rgba(0,0,0,0.18) 88%, rgba(0,0,0,0) 100%)',
                              WebkitMaskImage:
                                'linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.18) 12%, rgba(0,0,0,0.55) 24%, rgba(0,0,0,0.92) 38%, rgba(0,0,0,1) 50%, rgba(0,0,0,0.92) 62%, rgba(0,0,0,0.55) 76%, rgba(0,0,0,0.18) 88%, rgba(0,0,0,0) 100%)',
                              maskRepeat: 'no-repeat',
                              WebkitMaskRepeat: 'no-repeat',
                              maskSize: `100% ${pdfBand.bandHeight}px`,
                              WebkitMaskSize: `100% ${pdfBand.bandHeight}px`,
                              maskPosition: `0px ${pdfBand.bandTop}px`,
                              WebkitMaskPosition: `0px ${pdfBand.bandTop}px`,
                              transition:
                                'mask-position 340ms cubic-bezier(0.22, 1, 0.36, 1), -webkit-mask-position 340ms cubic-bezier(0.22, 1, 0.36, 1), mask-size 340ms ease, -webkit-mask-size 340ms ease',
                            }}
                            className="w-full h-full block"
                          />
                        </div>

                        {/* Layer 3: Soft 4-sided feathered green/red tracking tint wash (multiply preserves crisp ink & annotations) */}
                        <div
                          aria-hidden
                          style={{
                            transform: `translate3d(0, ${pdfBand.bandTop}px, 0)`,
                            height: `${pdfBand.bandHeight}px`,
                            opacity: pdfBand.visible ? 1 : 0,
                            mixBlendMode: 'multiply',
                            maskImage:
                              'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.42) 4%, rgba(0,0,0,0.88) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.88) 90%, rgba(0,0,0,0.42) 96%, rgba(0,0,0,0) 100%)',
                            WebkitMaskImage:
                              'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.42) 4%, rgba(0,0,0,0.88) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.88) 90%, rgba(0,0,0,0.42) 96%, rgba(0,0,0,0) 100%)',
                            background: isOffTrack
                              ? 'linear-gradient(180deg, rgba(254,205,211,0) 0%, rgba(254,215,219,0.12) 10%, rgba(254,215,219,0.36) 22%, rgba(254,205,211,0.72) 35%, rgba(253,164,175,0.92) 50%, rgba(254,205,211,0.72) 65%, rgba(254,215,219,0.36) 78%, rgba(254,215,219,0.12) 90%, rgba(254,205,211,0) 100%)'
                              : 'linear-gradient(180deg, rgba(220,252,235,0) 0%, rgba(220,252,235,0.12) 10%, rgba(224,252,237,0.36) 22%, rgba(212,249,230,0.70) 35%, rgba(167,243,208,0.92) 50%, rgba(212,249,230,0.70) 65%, rgba(224,252,237,0.36) 78%, rgba(220,252,235,0.12) 90%, rgba(220,252,235,0) 100%)',
                            transition:
                              'transform 340ms cubic-bezier(0.22, 1, 0.36, 1), height 340ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease',
                          }}
                          className={`pointer-events-none absolute inset-x-0 top-0 ${
                            isOffTrack && redAckActive ? 'tracker-red-ack-pulse' : ''
                          }`}
                        />
                        {/* Ctrl+F Xodo Search Hit Highlight on PDF Line */}
                        {pdfSearchHighlightBand && (
                          <div
                            aria-hidden
                            style={{
                              transform: `translate3d(0, ${pdfSearchHighlightBand.bandTop}px, 0)`,
                              height: `${pdfSearchHighlightBand.bandHeight}px`,
                              mixBlendMode: 'multiply',
                              maskImage:
                                'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.6) 6%, rgba(0,0,0,1) 14%, rgba(0,0,0,1) 86%, rgba(0,0,0,0.6) 94%, rgba(0,0,0,0) 100%)',
                              WebkitMaskImage:
                                'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.6) 6%, rgba(0,0,0,1) 14%, rgba(0,0,0,1) 86%, rgba(0,0,0,0.6) 94%, rgba(0,0,0,0) 100%)',
                              background:
                                'linear-gradient(180deg, rgba(253,224,71,0) 0%, rgba(253,224,71,0.55) 22%, rgba(250,204,21,0.75) 50%, rgba(253,224,71,0.55) 78%, rgba(253,224,71,0) 100%)',
                            }}
                            className="pointer-events-none absolute inset-x-0 top-0"
                          />
                        )}

                        {/* Layer 4a: Existing PDF/Xodo annotation selection indicator (deleted items are genuinely erased from the rendered page) */}
                        {drawMode && selectedExistingKey && (
                          <div className="pointer-events-none absolute inset-0 z-20">
                            {existingPageAnnots.map((ex) => {
                              const key = existingAnnotKey(ex);
                              const isDeleted = pendingAnnotDeletions.some((d) => existingAnnotKey(d) === key);
                              if (isDeleted || selectedExistingKey !== key) return null;
                              return (
                                <div
                                  key={`ex_${key}`}
                                  style={{
                                    left: `${ex.nx1 * 100}%`,
                                    top: `${ex.ny1 * 100}%`,
                                    width: `${Math.max(0.4, (ex.nx2 - ex.nx1) * 100)}%`,
                                    height: `${Math.max(0.4, (ex.ny2 - ex.ny1) * 100)}%`,
                                  }}
                                  className="absolute rounded-sm bg-rose-500/12 ring-2 ring-rose-500/90 transition-all"
                                >
                                  <button
                                    type="button"
                                    onPointerDown={(ev) => ev.stopPropagation()}
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      queueExistingAnnotDeletion(ex);
                                    }}
                                    title="حذف العلامة القديمة (Delete)"
                                    className="pointer-events-auto absolute -top-2.5 -right-2.5 z-30 w-5 h-5 rounded-full bg-rose-600 hover:bg-rose-700 text-white shadow flex items-center justify-center cursor-pointer"
                                  >
                                    <X size={11} />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Layer 4: Pending custom annotations (white boxes, yellow & blue markers) */}
                        {(currentPageAnnots.length > 0 || draftAnnot) && (
                          <div className={`absolute inset-0 z-20 ${drawMode ? '' : 'pointer-events-none'}`}>
                            {[...currentPageAnnots, ...(draftAnnot ? [draftAnnot] : [])].map((ann) => {
                              const isDraft = Boolean(draftAnnot && ann.id === draftAnnot.id);
                              const isSelected = drawMode && !isDraft && selectedAnnotId === ann.id;
                              const isWhite = ann.tool === 'white-box';
                              const bg = isWhite
                                ? '#FFFFFF'
                                : ann.tool === 'yellow-marker'
                                  ? 'rgba(255, 224, 51, 0.44)'
                                  : 'rgba(77, 171, 255, 0.40)';
                              const glowShadow = isWhite
                                ? 'none'
                                : ann.tool === 'yellow-marker'
                                  ? '0 0 8px 3px rgba(255, 224, 51, 0.30)'
                                  : '0 0 8px 3px rgba(77, 171, 255, 0.28)';
                              const blend = isWhite ? 'normal' : 'multiply';
                              return (
                                <div
                                  key={ann.id}
                                  onPointerDown={(ev) => {
                                    if (!drawMode || isDraft) return;
                                    beginAnnotEdit(ev, ann, 'move');
                                  }}
                                  style={{
                                    left: `${ann.nx1 * 100}%`,
                                    top: `${ann.ny1 * 100}%`,
                                    width: `${Math.max(0.2, (ann.nx2 - ann.nx1) * 100)}%`,
                                    height: `${Math.max(0.2, (ann.ny2 - ann.ny1) * 100)}%`,
                                    backgroundColor: bg,
                                    boxShadow: glowShadow,
                                    borderRadius: isWhite ? '0px' : '10px',
                                    mixBlendMode: blend as React.CSSProperties['mixBlendMode'],
                                  }}
                                  className={`absolute ${
                                    drawMode && !isDraft ? 'cursor-move' : 'pointer-events-none'
                                  } ${
                                    isSelected && !isWhite
                                      ? 'ring-2 ring-[#8A6520]/80'
                                      : ''
                                  }`}
                                >
                                  {isSelected && (
                                    <>
                                      {/* Delete button */}
                                      <button
                                        type="button"
                                        onPointerDown={(ev) => ev.stopPropagation()}
                                        onClick={(ev) => {
                                          ev.stopPropagation();
                                          deleteAnnotById(ann.id);
                                        }}
                                        title="حذف العلامة"
                                        className="absolute -top-2.5 -right-2.5 z-30 w-5 h-5 rounded-full bg-rose-600 hover:bg-rose-700 text-white shadow flex items-center justify-center cursor-pointer"
                                      >
                                        <X size={11} />
                                      </button>
                                      {/* 8 resize handles */}
                                      {([
                                        ['nw', '-top-1.5 -left-1.5 cursor-nwse-resize'],
                                        ['n', '-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize'],
                                        ['ne', '-top-1.5 -right-1.5 cursor-nesw-resize'],
                                        ['e', 'top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize'],
                                        ['se', '-bottom-1.5 -right-1.5 cursor-nwse-resize'],
                                        ['s', '-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize'],
                                        ['sw', '-bottom-1.5 -left-1.5 cursor-nesw-resize'],
                                        ['w', 'top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize'],
                                      ] as Array<[AnnotHandle, string]>).map(([h, cls]) => (
                                        <div
                                          key={h}
                                          onPointerDown={(ev) => beginAnnotEdit(ev, ann, h)}
                                          className={`absolute w-3 h-3 rounded-full bg-white border-2 border-[#8A6520] shadow-sm ${cls}`}
                                        />
                                      ))}
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : mushafLines.length > 0 ? (
                  <div
                    ref={linesContainerRef}
                    className={`hud-no-drag relative flex-1 min-h-0 flex flex-col overflow-y-auto overflow-x-hidden hud-scroll pt-2 pb-1.5 ${
                      isIntroSpecialPage ? 'justify-center gap-1.5 py-2' : 'justify-between'
                    }`}
                  >
                    {/* Smooth 3-Line 4-Sided Feathered Spotlight (top/bottom + left/right Gaussian fade) */}
                    <div
                      aria-hidden
                      onPointerDown={(ev) => {
                        if (ev.button === 0 && isOffTrack) {
                          startRedLongPress(ev.clientX, ev.clientY);
                        }
                      }}
                      onPointerMove={(ev) => moveRedLongPress(ev.clientX, ev.clientY)}
                      onPointerUp={cancelRedLongPress}
                      onPointerCancel={cancelRedLongPress}
                      onClick={(ev) => {
                        if (redLongPressFiredRef.current) {
                          redLongPressFiredRef.current = false;
                          ev.stopPropagation();
                        }
                      }}
                      style={{
                        transform: `translate3d(0, ${bandRect.top}px, 0)`,
                        height: `${bandRect.height}px`,
                        opacity: bandRect.visible ? 1 : 0,
                        border: 'none',
                        boxShadow: 'none',
                        borderRadius: 0,
                        maskImage:
                          'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.42) 4%, rgba(0,0,0,0.88) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.88) 90%, rgba(0,0,0,0.42) 96%, rgba(0,0,0,0) 100%)',
                        WebkitMaskImage:
                          'linear-gradient(90deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0.42) 4%, rgba(0,0,0,0.88) 10%, rgba(0,0,0,1) 15%, rgba(0,0,0,1) 85%, rgba(0,0,0,0.88) 90%, rgba(0,0,0,0.42) 96%, rgba(0,0,0,0) 100%)',
                        background: isOffTrack
                          ? 'linear-gradient(180deg, rgba(254,205,211,0) 0%, rgba(254,215,219,0.12) 10%, rgba(254,215,219,0.34) 22%, rgba(254,205,211,0.70) 35%, rgba(253,164,175,0.95) 50%, rgba(254,205,211,0.70) 65%, rgba(254,215,219,0.34) 78%, rgba(254,215,219,0.12) 90%, rgba(254,205,211,0) 100%)'
                          : 'linear-gradient(180deg, rgba(220,252,235,0) 0%, rgba(220,252,235,0.12) 10%, rgba(224,252,237,0.34) 22%, rgba(212,249,230,0.68) 35%, rgba(167,243,208,0.95) 50%, rgba(212,249,230,0.68) 65%, rgba(224,252,237,0.34) 78%, rgba(220,252,235,0.12) 90%, rgba(220,252,235,0) 100%)',
                        transition:
                          'transform 340ms cubic-bezier(0.22, 1, 0.36, 1), height 340ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease',
                      }}
                      className={`${canAcceptOffTrackJump ? 'cursor-pointer' : 'pointer-events-none'} absolute inset-x-0 top-0 z-0 ${
                        isOffTrack && redAckActive ? 'tracker-red-ack-pulse' : ''
                      }`}
                    />

                    {mushafLines.map((ln, rowIdx) => {
                      const startingSurahs = surahStartByLine.get(ln.l) || [];
                      const isActiveLine = activeLineNumber === ln.l;
                      const dist = activeLineIdx >= 0 ? Math.abs(rowIdx - activeLineIdx) : 99;
                      const lineOpacity =
                        dist === 0
                          ? 1
                          : dist === 1
                            ? Math.min(0.75, Math.max(pageOpacity + 0.3, 0.65))
                            : dist === 2
                              ? Math.min(1, pageOpacity + 0.08)
                              : pageOpacity;
                      const lineColor = dist === 0 ? '#051B11' : dist === 1 ? '#2A2117' : '#2B2116';
                      const info = lineLayouts[ln.l] || { fontSize: 19, mode: isIntroSpecialPage ? 'center' : 'justify' };
                      const isCentered = info.mode === 'center';

                      return (
                        <Fragment key={`ln_${ln.l}`}>
                          {startingSurahs.map((sId) => {
                            const showBasmalah = sId !== 1 && sId !== 9;
                            return (
                              <div
                                key={`sh_${ln.l}_${sId}`}
                                style={{ opacity: chromeOpacity, transition: 'opacity 320ms ease' }}
                                className="relative z-10 shrink-0 my-0.5 text-center"
                              >
                                <div
                                  className="w-full py-0.5 px-2.5 rounded-md border border-[#B89452]/75 text-[#52390D] text-[14px] font-bold shadow-sm"
                                  style={{
                                    background:
                                      'linear-gradient(90deg, rgba(184,148,82,0.12), rgba(16,185,129,0.12), rgba(184,148,82,0.22), rgba(16,185,129,0.12), rgba(184,148,82,0.12))',
                                    fontFamily: MUSHAF_FONT_FAMILY,
                                  }}
                                >
                                  سُورَةُ {surahNamesMap.get(sId) || sId}
                                </div>
                                {showBasmalah && (
                                  <div
                                    className="text-center text-[17px] text-[#2B1F0B] leading-[1.4] mt-0.5"
                                    style={{ fontFamily: MUSHAF_FONT_FAMILY }}
                                  >
                                    {formatUthmaniForKfgqpc('بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ')}
                                  </div>
                                )}
                              </div>
                            );
                          })}

                          <div
                            ref={(el) => {
                              lineRowRefs.current[ln.l] = el;
                            }}
                            onPointerDown={(ev) => {
                              if (ev.button === 0 && isActiveLine && isOffTrack) {
                                startRedLongPress(ev.clientX, ev.clientY);
                              }
                            }}
                            onPointerMove={(ev) => moveRedLongPress(ev.clientX, ev.clientY)}
                            onPointerUp={cancelRedLongPress}
                            onPointerCancel={cancelRedLongPress}
                            onClick={(ev) => {
                              if (redLongPressFiredRef.current) {
                                redLongPressFiredRef.current = false;
                                ev.stopPropagation();
                              }
                            }}
                            title={
                              isActiveLine && isOffTrack
                                ? 'ضغطة مطوّلة: بحث قريب (صفحة سابقة وتالية)'
                                : undefined
                            }
                            className={`mushaf-line-crisp relative z-10 w-full px-1.5 flex items-baseline flex-nowrap whitespace-nowrap leading-[1.48] ${
                              isCentered ? 'justify-center gap-[0.34em]' : 'justify-between gap-[0.08em]'
                            } ${isActiveLine && canAcceptOffTrackJump ? 'cursor-pointer' : ''} ${
                              activeSearchHit && activeSearchHit.line === ln.l ? 'bg-amber-300/45 rounded-lg' : ''
                            }`}
                            style={{
                              fontFamily: MUSHAF_FONT_FAMILY,
                              fontSize: `${info.fontSize}px`,
                              fontFeatureSettings: '"liga" 1, "calt" 1',
                              opacity: lineOpacity,
                              color: lineColor,
                              textShadow:
                                dist === 0 && pageOpacity < 0.75
                                  ? '0 0 8px rgba(236, 253, 245, 0.92)'
                                  : undefined,
                              transition: 'opacity 320ms ease, color 320ms ease',
                            }}
                          >
                            {ln.items.map((it, idx) => {
                              if (it.kind === 'end') {
                                return (
                                  <span
                                    key={`e_${ln.l}_${it.s}_${it.a}_${idx}`}
                                    className="inline-block text-[#8A6520] shrink-0 select-none"
                                  >
                                    {toHindiDigits(it.e ?? it.a)}
                                  </span>
                                );
                              }

                              const displayTxt = formatUthmaniForKfgqpc(it.t || '');
                              if (it.kind === 'mark') {
                                return (
                                  <span key={`m_${ln.l}_${idx}`} className="inline-block text-[#8A6520] shrink-0">
                                    {displayTxt}
                                  </span>
                                );
                              }

                              const flatIdx = it.flatIdx ?? -1;
                              return (
                                <span
                                  key={`w_${ln.l}_${flatIdx}_${idx}`}
                                  onClick={(ev) => {
                                    if (redLongPressFiredRef.current) {
                                      redLongPressFiredRef.current = false;
                                      ev.stopPropagation();
                                      return;
                                    }
                                    cancelPeek(false);
                                    if (flatIdx >= 0) void window.correctorAPI?.trackerJumpToWord?.(flatIdx);
                                  }}
                                  className="inline-block cursor-pointer rounded hover:bg-[#B89452]/15 transition-colors duration-200"
                                >
                                  {displayTxt}
                                </span>
                              );
                            })}
                          </div>
                        </Fragment>
                      );
                    })}
                  </div>
                ) : (
                  <div
                    style={{ opacity: pageOpacity }}
                    className="flex-1 min-h-0 overflow-y-auto hud-scroll mushaf-page-text text-[20px] leading-[2.05] text-[#1B150E] select-text"
                  >
                    {pageAyahs.map((ay, idx) => (
                      <span key={`${ay.surah}:${ay.ayah}:${idx}`}>
                        {ay.words.map((w, wPos) => (
                          <Fragment key={`fb_${wPos}`}>
                            <span className="inline">{formatUthmaniForKfgqpc(w.uthmani)}</span>{' '}
                          </Fragment>
                        ))}
                        <span className="inline text-[#8A6520] mx-0.5">{toHindiDigits(ay.ayah)}</span>{' '}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Bottom Classic Editable Page Number Footer + Next Page Catchword Preview (no effect on margins) */}
          <div
            dir="rtl"
            style={{ opacity: chromeOpacity, transition: 'opacity 280ms ease' }}
            className={`${dragRegionClass} ${
              isClickThrough ? 'cursor-default' : 'cursor-grab'
            } relative hover:!opacity-100 shrink-0 h-[50px] px-8 bg-[#EFE2C1]/92 border-t border-[#B89452]/45 grid grid-cols-[1fr_auto_1fr] items-center gap-2`}
          >
            {/* Right slot (RTL start): Previous page end preview */}
            <div className="min-w-0 flex items-center justify-start">
              {displayedPage > 1 && activePrevPagePreview && (
                <div
                  style={{
                    fontFamily: MUSHAF_FONT_FAMILY,
                    opacity: 0.9,
                    transition: 'opacity 300ms ease',
                  }}
                  title={`آخر الصفحة ${activePrevPagePreview.page}${activePrevPagePreview.surahName ? ` — سورة ${activePrevPagePreview.surahName}` : ''}`}
                  className="pointer-events-none max-w-full text-[19px] leading-[1.6] text-[#2B1B06] select-none flex items-center gap-1.5"
                >
                  <span className="text-[#8A6520] text-[13px] font-sans shrink-0 leading-none">→</span>
                  <span className="truncate py-1">{formatUthmaniForKfgqpc(activePrevPagePreview.wordsText)}</span>
                </div>
              )}
            </div>

            {/* Center slot: Prev button + Editable Page Number + Next button aligned on one horizontal line */}
            <div className="flex items-center justify-center gap-2.5 shrink-0">
              <button
                type="button"
                disabled={displayedPage <= 1}
                onClick={() => peekPage(displayedPage - 1)}
                title="الصفحة السابقة"
                className="hud-no-drag w-8 h-8 p-0 flex items-center justify-center shrink-0 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
              >
                <ChevronRight size={15} />
              </button>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  commitFooterPageEdit();
                  pageInputRef.current?.blur();
                }}
                className="hud-no-drag h-8 flex items-center justify-center shrink-0"
              >
                <input
                  ref={pageInputRef}
                  type="text"
                  inputMode="numeric"
                  value={editingPage ? pageInput : String(displayedPage)}
                  onFocus={(e) => {
                    setEditingPage(true);
                    setPageInput(String(displayedPage));
                    const target = e.currentTarget;
                    window.setTimeout(() => target.select(), 0);
                  }}
                  onChange={(e) => setPageInput(e.target.value)}
                  onBlur={commitFooterPageEdit}
                  title="انقر لتغيير رقم الصفحة"
                  dir="ltr"
                  style={{ fontFamily: DIGITS_FONT_FAMILY }}
                  className="w-14 h-8 p-0 m-0 text-center bg-transparent border-none text-[19px] leading-[32px] font-bold tracking-wide text-[#3B2609] tabular-nums -translate-y-[1px] focus:outline-none cursor-pointer selection:bg-[#B89452]/30"
                />
              </form>

              <button
                type="button"
                disabled={displayedPage >= 604}
                onClick={() => peekPage(displayedPage + 1)}
                title="الصفحة التالية"
                className="hud-no-drag w-8 h-8 p-0 flex items-center justify-center shrink-0 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
              >
                <ChevronLeft size={15} />
              </button>
            </div>

            {/* Left slot (RTL end): Next page start preview */}
            <div className="min-w-0 flex items-center justify-end">
              {displayedPage < 604 && activeNextPagePreview && (
                <div
                  style={{
                    fontFamily: MUSHAF_FONT_FAMILY,
                    opacity: isNearPageEnd ? 1 : 0.9,
                    transition: 'opacity 300ms ease',
                  }}
                  title={`أول الصفحة ${activeNextPagePreview.page}${activeNextPagePreview.surahName ? ` — سورة ${activeNextPagePreview.surahName}` : ''}`}
                  className="pointer-events-none max-w-full text-[19px] leading-[1.6] text-[#2B1B06] select-none flex items-center gap-1.5"
                >
                  <span className="truncate py-1">{formatUthmaniForKfgqpc(activeNextPagePreview.wordsText)}</span>
                  <span className="text-[#8A6520] text-[13px] font-sans shrink-0 leading-none">←</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Easy Corner Resize Handles on All 4 Corners (preserve Mushaf aspect ratio smoothly) */}
        <div
          onPointerDown={(e) => startCornerResize('top-right', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute top-0 right-0 z-30 w-5 h-5 cursor-nesw-resize flex items-start justify-end pt-1.5 pr-1.5"
        >
          <span className="block w-3 h-3 border-r-2 border-t-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-tr transition-colors" />
        </div>
        <div
          onPointerDown={(e) => startCornerResize('top-left', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute top-0 left-0 z-30 w-5 h-5 cursor-nwse-resize flex items-start justify-start pt-1.5 pl-1.5"
        >
          <span className="block w-3 h-3 border-l-2 border-t-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-tl transition-colors" />
        </div>
        <div
          onPointerDown={(e) => startCornerResize('bottom-right', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute bottom-0 right-0 z-30 w-6 h-6 cursor-nwse-resize flex items-end justify-end pb-1.5 pr-1.5"
        >
          <span className="block w-3 h-3 border-r-2 border-b-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-br transition-colors" />
        </div>
        <div
          onPointerDown={(e) => startCornerResize('bottom-left', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute bottom-0 left-0 z-30 w-6 h-6 cursor-nesw-resize flex items-end justify-start pb-1.5 pl-1.5"
        >
          <span className="block w-3 h-3 border-l-2 border-b-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-bl transition-colors" />
        </div>
      </div>
    </div>
  );
}
