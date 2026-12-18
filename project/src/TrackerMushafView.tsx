import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Compass,
  ExternalLink,
  Eye,
  FileText,
  GripVertical,
  Loader2,
  MousePointerClick,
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

function getPdfLineGridSpec(layoutKind: 'mushaf620' | 'mushaf604', stdPage: number) {
  if (layoutKind === 'mushaf620') {
    if (stdPage === 1) return { topFrac: 0.116, botFrac: 0.520, startL: 2, count: 7 };
    if (stdPage === 2) return { topFrac: 0.596, botFrac: 0.955, startL: 3, count: 6 };
    return { topFrac: 0.048003, botFrac: 0.966397, startL: 1, count: 15 };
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
  imgHeight: number
) {
  const { topFrac, botFrac, startL, count } = getPdfLineGridSpec(layoutKind, stdPage);
  const idx = Math.max(0, Math.min(count - 1, lineNum - startL));
  const lineFracH = (botFrac - topFrac) / Math.max(1, count);
  const centerFrac = topFrac + (idx + 0.5) * lineFracH;
  const lineH = Math.max(14, lineFracH * imgHeight);
  const centerY = centerFrac * imgHeight;
  const bandHeight = Math.round(lineH * 3.35);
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
  const [pageOpacity, setPageOpacity] = useState<number>(0.6);
  const [interactiveOverride, setInteractiveOverride] = useState<boolean>(false);
  const [explicitClickThrough, setExplicitClickThrough] = useState<boolean>(false);
  const [autoMirrorXodo, setAutoMirrorXodo] = useState<boolean>(false);
  const [ctrlHeld, setCtrlHeld] = useState<boolean>(false);
  const [opacityToast, setOpacityToast] = useState<string | null>(null);
  const [boxWidth, setBoxWidth] = useState<number>(380);
  const [boxHeight, setBoxHeight] = useState<number>(540);
  const [fontLoadedTick, setFontLoadedTick] = useState<number>(0);
  const [lineLayouts, setLineLayouts] = useState<Record<number, LineLayoutInfo>>({});
  const [nextPagePreview, setNextPagePreview] = useState<NextPagePreview | null>(null);
  const [viewMode, setViewMode] = useState<'pdf' | 'digital'>('pdf');
  const [pdfPageData, setPdfPageData] = useState<PdfPageData | null>(null);
  const [pdfImgRect, setPdfImgRect] = useState<PdfImgRect | null>(null);
  const [bandRect, setBandRect] = useState<{ top: number; height: number; visible: boolean }>({
    top: 0,
    height: 28,
    visible: false,
  });

  const linesContainerRef = useRef<HTMLDivElement | null>(null);
  const pdfContainerRef = useRef<HTMLDivElement | null>(null);
  const pdfCacheRef = useRef<Map<string, PdfPageData>>(new Map());
  const pdfReqSeqRef = useRef<number>(0);
  const activePdfSourceRef = useRef<string>('');
  const measureHostRef = useRef<HTMLDivElement | null>(null);
  const lineRowRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const pageInputRef = useRef<HTMLInputElement | null>(null);
  const lastTrackedCursorRef = useRef<number>(-1);
  const latestTrackedPageRef = useRef<number>(1);
  const loadedPageRef = useRef<number>(0);
  const manualPeekUntilRef = useRef<number>(0);
  const peekTimerRef = useRef<number | null>(null);
  const opacityToastTimerRef = useRef<number | null>(null);
  const clickThroughDelayTimerRef = useRef<number | null>(null);
  const numpadTriggeredRef = useRef<boolean>(false);
  const holdXodoTimerRef = useRef<number | null>(null);
  const holdStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextWordClickRef = useRef<boolean>(false);
  const lastAutoMirroredPageRef = useRef<number>(0);

  const isClickThrough = !interactiveOverride && (pageOpacity < 0.99 || explicitClickThrough);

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
    setDisplayedPage(p);
    setPageInput(String(p));
    try {
      const res = await api.getTrackerPage(p);
      if (loadedPageRef.current !== p) return;
      if (res?.surahs && res.surahs.length > 0) setSurahs(res.surahs);
      setPageAyahs(res?.ayahs || []);
      setMushafLines(Array.isArray(res?.mushafLines) ? res.mushafLines : []);
      setSurahStarts(Array.isArray(res?.surahStarts) ? res.surahStarts : []);
      setNextPagePreview(res?.nextPagePreview || null);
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

  const peekPage = useCallback((pageNum: number) => {
    const p = Math.max(1, Math.min(604, Math.trunc(Number(pageNum) || 1)));
    manualPeekUntilRef.current = Date.now() + PEEK_DURATION_MS;
    setIsPeeking(true);
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
    }
    void loadPage(p);
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null;
      manualPeekUntilRef.current = 0;
      setIsPeeking(false);
      if (latestTrackedPageRef.current && latestTrackedPageRef.current !== loadedPageRef.current) {
        void loadPage(latestTrackedPageRef.current);
      }
    }, PEEK_DURATION_MS);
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
      const nextPage = st.position?.page || 1;
      latestTrackedPageRef.current = nextPage;

      if (nextCursor !== lastTrackedCursorRef.current || nextPage !== loadedPageRef.current) {
        lastTrackedCursorRef.current = nextCursor;
        const currentlyPeeking = Date.now() < manualPeekUntilRef.current;
        if (!currentlyPeeking && nextPage !== loadedPageRef.current) {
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
      if (holdXodoTimerRef.current !== null) {
        window.clearTimeout(holdXodoTimerRef.current);
        holdXodoTimerRef.current = null;
      }
      if (unsubState) unsubState();
      if (unsubClickThrough) unsubClickThrough();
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

  // Numpad 0..9 transparency control + Ctrl state tracking for Ctrl+Hold Xodo mirror
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control') setCtrlHeld(true);
      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) {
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

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control') {
        setCtrlHeld(false);
        if (holdXodoTimerRef.current !== null) {
          window.clearTimeout(holdXodoTimerRef.current);
          holdXodoTimerRef.current = null;
        }
      }
    };

    const onBlur = () => {
      setCtrlHeld(false);
      if (holdXodoTimerRef.current !== null) {
        window.clearTimeout(holdXodoTimerRef.current);
        holdXodoTimerRef.current = null;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [showToast]);

  // Track inner lines container width AND height cleanly so all 15 lines always fit without clipping Line 1
  const studentPdfPath = trackerState?.student?.sourcePdfPath || '';
  const activePdfPath = studentPdfPath || pdfPageData?.sourcePdfPath || '';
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
    const cachePrefix = studentPdfPath || activePdfSourceRef.current || '__auto__';
    const cacheKey = `${cachePrefix}|${pageNum}`;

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
        prefetchAdjacent: true,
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
        if (resolvedSource) {
          pdfCacheRef.current.set(`${resolvedSource}|${pageNum}`, item);
        }
        setPdfPageData(item);
      } else {
        setPdfPageData(null);
      }
    } catch {
      if (pdfReqSeqRef.current === seq) {
        setPdfPageData(null);
      }
    }
  }, [studentPdfPath]);

  useEffect(() => {
    if (viewMode !== 'pdf') return;
    void fetchStudentPdfPage(displayedPage, false);
  }, [viewMode, displayedPage, studentPdfPath, fetchStudentPdfPage]);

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
  const dragRegionClass = !isClickThrough && !ctrlHeld ? 'hud-drag' : 'hud-no-drag';

  const pdfBand = useMemo(() => {
    if (
      !isPdfDisplayActive ||
      !pdfPageData ||
      !pdfImgRect ||
      !isLocked ||
      isPeeking ||
      !pos ||
      pos.page !== displayedPage ||
      activeLineNumber === null
    ) {
      return { visible: false, bandTop: 0, bandHeight: 36 };
    }
    const band = computePdfLineBand(pdfPageData.layoutKind, displayedPage, activeLineNumber, pdfImgRect.height);
    return {
      visible: true,
      bandTop: band.bandTop,
      bandHeight: band.bandHeight,
    };
  }, [isPdfDisplayActive, pdfPageData, pdfImgRect, isLocked, isPeeking, pos, displayedPage, activeLineNumber]);

  const handlePdfStageClick = useCallback((ev: React.MouseEvent<HTMLDivElement>) => {
    if (suppressNextWordClickRef.current) {
      ev.stopPropagation();
      return;
    }
    if (!pdfImgRect || !pdfPageData) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const clickX = ev.clientX - rect.left;
    const clickY = ev.clientY - rect.top;

    if (
      isOffTrack &&
      canAcceptOffTrackJump &&
      pdfBand.visible &&
      clickY >= pdfBand.bandTop &&
      clickY <= pdfBand.bandTop + pdfBand.bandHeight
    ) {
      ev.stopPropagation();
      acceptOffTrackJump();
      return;
    }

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
  }, [pdfImgRect, pdfPageData, isOffTrack, canAcceptOffTrackJump, pdfBand, mushafLines, displayedPage, acceptOffTrackJump, cancelPeek]);

  // Optional auto-mirror Xodo whenever tracked page changes cleanly
  useEffect(() => {
    if (!autoMirrorXodo || !isLocked || isPeeking || !pos?.page) return;
    if (pos.page === lastAutoMirroredPageRef.current) return;
    lastAutoMirroredPageRef.current = pos.page;
    void window.correctorAPI?.trackerOpenInXodo?.(pos.page, { keepFocus: true });
  }, [autoMirrorXodo, isLocked, isPeeking, pos?.page]);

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

  const startCornerResize = useCallback((corner: 'bottom-left' | 'bottom-right', ev: React.PointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.screenX;
    const startY = ev.screenY;
    const startW = window.outerWidth || 460;
    const ratio = 460 / 720;
    let rafId: number | null = null;
    let latestW = startW;

    const flush = () => {
      rafId = null;
      void window.correctorAPI?.trackerSetSize?.({
        width: latestW,
        anchorRight: corner === 'bottom-left',
      });
    };

    const onMove = (me: PointerEvent) => {
      const dx = me.screenX - startX;
      const dy = me.screenY - startY;
      const deltaW =
        Math.abs(dx) >= Math.abs(dy)
          ? corner === 'bottom-right'
            ? dx
            : -dx
          : Math.round(dy * ratio);
      latestW = Math.round(startW + deltaW);
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flush);
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      flush();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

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

  const cancelCtrlHoldXodo = () => {
    if (holdXodoTimerRef.current !== null) {
      window.clearTimeout(holdXodoTimerRef.current);
      holdXodoTimerRef.current = null;
    }
    holdStartPosRef.current = null;
  };

  const handleRootPointerDownCapture = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (isClickThrough || !ev.ctrlKey || ev.button !== 0) {
      cancelCtrlHoldXodo();
      return;
    }
    cancelCtrlHoldXodo();
    holdStartPosRef.current = { x: ev.clientX, y: ev.clientY };
    const targetPage = pos?.page || displayedPage;
    holdXodoTimerRef.current = window.setTimeout(() => {
      holdXodoTimerRef.current = null;
      holdStartPosRef.current = null;
      suppressNextWordClickRef.current = true;
      window.setTimeout(() => { suppressNextWordClickRef.current = false; }, 450);
      void window.correctorAPI?.trackerOpenInXodo?.(targetPage);
      showToast('تم فتح الصفحة في Xodo', 1100);
    }, 500);
  };

  const handleRootPointerMoveCapture = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (!holdXodoTimerRef.current || !holdStartPosRef.current) return;
    if (!ev.ctrlKey) {
      cancelCtrlHoldXodo();
      return;
    }
    const dx = ev.clientX - holdStartPosRef.current.x;
    const dy = ev.clientY - holdStartPosRef.current.y;
    if (dx * dx + dy * dy > 144) {
      cancelCtrlHoldXodo();
    }
  };

  return (
    <div
      onPointerDownCapture={handleRootPointerDownCapture}
      onPointerMoveCapture={handleRootPointerMoveCapture}
      onPointerUpCapture={cancelCtrlHoldXodo}
      onPointerCancelCapture={cancelCtrlHoldXodo}
      className={`${dragRegionClass} w-full h-full p-1`}
    >
      <div className="relative w-full h-full rounded-2xl text-[#1B150E] flex flex-col overflow-hidden">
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
            className="pointer-events-none absolute top-11 left-1/2 -translate-x-1/2 z-30 px-2.5 py-0.5 rounded-full bg-[#3B2A10]/90 text-[#FBF5E6] text-xs font-bold shadow-md"
          >
            {opacityToast}
          </div>
        )}

        {/* Layer 2: Interactive Foreground */}
        <div className="relative z-10 flex-1 min-h-0 flex flex-col">
          {/* Tier 1: Window Title Bar (centered Acme student/Mushaf title, status right, visibility/close left) */}
          <div
            dir="rtl"
            style={{ opacity: chromeOpacity, transition: 'opacity 280ms ease' }}
            className={`${dragRegionClass} hover:!opacity-100 relative shrink-0 h-8 px-2.5 bg-gradient-to-b from-[#EAD9B1]/95 to-[#EFE2C1]/92 border-b border-[#B89452]/35 flex items-center justify-between gap-2 ${
              isClickThrough ? 'cursor-default' : 'cursor-grab'
            }`}
          >
            <div className="flex items-center gap-1.5 shrink-0 z-10">
              <GripVertical size={14} className="text-[#8A6520]/70 shrink-0" />
              <span
                onClick={canAcceptOffTrackJump ? acceptOffTrackJump : undefined}
                title={canAcceptOffTrackJump ? 'انقر للانتقال للمكان الجديد' : undefined}
                className={`w-2 h-2 rounded-full shrink-0 transition-all duration-200 ${statusDotClass} ${
                  canAcceptOffTrackJump ? 'hud-no-drag cursor-pointer hover:scale-150' : ''
                }`}
              />
              {isLoadingModel && (
                <span className="flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-[#7C5613] border border-amber-600/30 shrink-0">
                  <Loader2 size={10} className="animate-spin" />
                  <span>{asr?.state === 'downloading' ? 'تحميل' : 'تجهيز'}</span>
                </span>
              )}
              {!isLoadingModel && isOffTrack && (
                <button
                  type="button"
                  onClick={canAcceptOffTrackJump ? acceptOffTrackJump : undefined}
                  title={lastHeardHint ? `اضغط للانتقال إلى موضع الطالب\n${lastHeardHint}` : 'اضغط للانتقال إلى موضع الطالب'}
                  className={`hud-no-drag text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-600/15 text-rose-800 border border-rose-600/35 shrink-0 whitespace-nowrap ${
                    canAcceptOffTrackJump ? 'cursor-pointer hover:bg-rose-600/25' : ''
                  }`}
                >
                  {offTrackPageNum ? `خارج المسار — ص ${toHindiDigits(offTrackPageNum)}` : 'خارج المسار'}
                </button>
              )}
              {!isLoadingModel && !isOffTrack && isReady && isPeeking && (
                <span
                  title={lastHeardHint}
                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-[#7C5613] border border-amber-600/30 shrink-0 whitespace-nowrap"
                >
                  تصفح
                </span>
              )}
              {!isLoadingModel && !isOffTrack && isReady && !isPeeking && isLocked && activeLineNumber !== null && isResyncing && (
                <span
                  title={lastHeardHint}
                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-[#7C5613] border border-amber-600/35 animate-pulse shrink-0 whitespace-nowrap"
                >
                  يعيد المزامنة...
                </span>
              )}
              {!isLoadingModel && !isOffTrack && isReady && !isPeeking && isLocked && activeLineNumber !== null && !isResyncing && waitingForSpeech && (
                <span
                  title={lastHeardHint}
                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-[#7C5613] border border-amber-600/25 shrink-0 whitespace-nowrap"
                >
                  بانتظار الصوت
                </span>
              )}
              {!isLoadingModel && !isOffTrack && isReady && !isPeeking && isLocked && activeLineNumber !== null && !isResyncing && !waitingForSpeech && (
                <span
                  title={lastHeardHint}
                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-700/15 text-emerald-900 border border-emerald-700/30 shrink-0"
                >
                  يتتبع
                </span>
              )}
              {!isLoadingModel && !isOffTrack && isReady && !isPeeking && (!isLocked || activeLineNumber === null) && (
                <span
                  title={lastHeardHint}
                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-700/15 text-emerald-900 border border-emerald-700/30 animate-pulse shrink-0 whitespace-nowrap"
                >
                  جاري الاستماع...
                </span>
              )}
            </div>

            {/* Dead-Center Window Title in Acme Font (no green dot) */}
            {trackerStudentTitle && (
              <div
                title={trackerStudentTitle.tooltip}
                className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 max-w-[54%] px-2 text-center"
              >
                <span
                  dir="auto"
                  style={{ fontFamily: TITLE_ACME_FONT_FAMILY }}
                  className="block text-[16px] font-normal tracking-[0.03em] text-[#2F1E06] truncate leading-none drop-shadow-[0_1px_0_rgba(255,255,255,0.65)]"
                >
                  {trackerStudentTitle.label}
                </span>
              </div>
            )}

            <div className="hud-no-drag flex items-center gap-1 shrink-0 z-10">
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
                  className="hud-no-drag flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-600/90 hover:bg-amber-700 text-white text-[10px] font-bold border border-amber-700 shadow-sm transition-colors shrink-0 cursor-pointer"
                >
                  <MousePointerClick size={11} />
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
                  className="p-1 rounded-lg bg-[#FDF9EE]/80 hover:bg-white border border-[#B89452]/45 text-[#5C4520] transition-colors shrink-0"
                >
                  <Eye size={13} />
                </button>
              )}

              <button
                type="button"
                onClick={() => void window.correctorAPI?.trackerToggle?.()}
                title="إغلاق"
                className="p-1 rounded-lg hover:bg-[#B89452]/20 text-[#5C4520] hover:text-[#1B150E] transition-colors shrink-0"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          {/* Tier 2: Compact Navigation & Quick Actions Toolbar */}
          <div
            dir="rtl"
            style={{ opacity: chromeOpacity, transition: 'opacity 280ms ease' }}
            className={`${dragRegionClass} hover:!opacity-100 shrink-0 h-7 px-2.5 bg-[#F4EAD0]/88 border-b border-[#B89452]/45 flex items-center justify-between gap-2 ${
              isClickThrough ? 'cursor-default' : 'cursor-grab'
            }`}
          >
            <div className="hud-no-drag flex items-center min-w-0">
              <select
                value={currentSurah}
                onChange={(e) => {
                  cancelPeek(false);
                  const sId = Number(e.target.value);
                  void window.correctorAPI?.trackerSetSurah?.(sId);
                }}
                className="min-w-[110px] max-w-[175px] bg-[#FDF9EE] hover:bg-white text-[11px] font-bold text-[#3B2A10] rounded-md py-0.5 px-2 truncate cursor-pointer focus:outline-none border border-[#B89452]/55"
              >
                {surahs.map(s => (
                  <option key={s.id} value={s.id} className="bg-[#FBF5E6] text-[#1B150E]">
                    {s.id}. {s.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="hud-no-drag flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  cancelPeek(false);
                  void window.correctorAPI?.trackerSetAuto?.();
                }}
                title="تتبع تلقائي"
                className={`p-1 rounded-md transition-colors shrink-0 border ${
                  !isLocked
                    ? 'bg-emerald-700/25 text-emerald-950 border-emerald-700/55 animate-pulse'
                    : isReady
                      ? 'bg-emerald-700/15 hover:bg-emerald-700/25 text-emerald-900 border-emerald-700/35'
                      : 'bg-[#FDF9EE]/80 hover:bg-white text-[#5C4520] border-[#B89452]/40'
                }`}
              >
                <Compass size={13} />
              </button>

              <button
                type="button"
                onClick={() => void window.correctorAPI?.trackerOpenReplay?.()}
                title="إسماع الطالب (G3)"
                className="p-1 rounded-md bg-[#FDF9EE]/80 hover:bg-white border border-[#B89452]/45 text-[#7C5613] transition-colors shrink-0"
              >
                <AudioLines size={13} />
              </button>

              <button
                type="button"
                onClick={() => void window.correctorAPI?.trackerOpenInXodo?.(pos?.page || displayedPage)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const nextMirror = !autoMirrorXodo;
                  setAutoMirrorXodo(nextMirror);
                  lastAutoMirroredPageRef.current = nextMirror ? (pos?.page || displayedPage) : 0;
                  showToast(nextMirror ? 'مزامنة Xodo التلقائية: مفعّلة' : 'مزامنة Xodo التلقائية: متوقفة', 1250);
                }}
                title="فتح في Xodo (أو Ctrl+ضغطة نصف ثانية) | كليك يمين: مزامنة تلقائية"
                className={`relative p-1 rounded-md border transition-colors shrink-0 ${
                  autoMirrorXodo
                    ? 'bg-emerald-700/15 hover:bg-emerald-700/25 border-emerald-700/45 text-emerald-900'
                    : 'bg-[#FDF9EE]/80 hover:bg-white border-[#B89452]/45 text-[#7C5613]'
                }`}
              >
                <ExternalLink size={13} />
                {autoMirrorXodo && (
                  <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-emerald-600 border border-white" />
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  const next = viewMode === 'pdf' ? 'digital' : 'pdf';
                  setViewMode(next);
                  showToast(next === 'pdf' ? 'عرض مصحف الطالب بالعلامات' : 'عرض المصحف الرقمي', 1100);
                }}
                title={viewMode === 'pdf' ? 'التبديل للمصحف الرقمي' : 'عرض مصحف الطالب بالعلامات والمربعات'}
                className={`p-1 rounded-md border transition-colors shrink-0 ${
                  isPdfDisplayActive
                    ? 'bg-emerald-700/15 hover:bg-emerald-700/25 border-emerald-700/40 text-emerald-900'
                    : 'bg-[#FDF9EE]/80 hover:bg-white border-[#B89452]/45 text-[#7C5613]'
                }`}
              >
                {viewMode === 'pdf' ? <FileText size={13} /> : <BookOpen size={13} />}
              </button>
            </div>
          </div>

          {/* Authentic Student PDF Mushaf (with highlights/boxes/notes) OR 15-Line Digital Uthmani Mushaf */}
          <div dir="rtl" className={`${dragRegionClass} flex-1 min-h-0 ${isPdfDisplayActive ? 'px-1.5 py-1' : 'px-2.5 py-2'} flex flex-col`}>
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

                {isPdfDisplayActive && pdfPageData ? (
                  <div
                    ref={pdfContainerRef}
                    className="hud-no-drag relative flex-1 min-h-0 w-full h-full overflow-hidden select-none"
                  >
                    {pdfImgRect && (
                      <div
                        onClick={handlePdfStageClick}
                        title={isOffTrack && canAcceptOffTrackJump ? 'انقر داخل الشريط للانتقال لموضع الطالب' : 'انقر على أي كلمة لتوجيه التتبع إليها'}
                        style={{
                          left: `${pdfImgRect.left}px`,
                          top: `${pdfImgRect.top}px`,
                          width: `${pdfImgRect.width}px`,
                          height: `${pdfImgRect.height}px`,
                        }}
                        className="absolute cursor-pointer rounded-lg overflow-hidden shadow-sm"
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
                          className="pointer-events-none absolute inset-x-0 top-0"
                        />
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
                      onClick={canAcceptOffTrackJump ? acceptOffTrackJump : undefined}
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
                      className={`${canAcceptOffTrackJump ? 'cursor-pointer' : 'pointer-events-none'} absolute inset-x-0 top-0 z-0`}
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
                            onClick={isActiveLine && canAcceptOffTrackJump ? acceptOffTrackJump : undefined}
                            title={isActiveLine && canAcceptOffTrackJump ? 'انقر للانتقال للمكان الجديد' : undefined}
                            className={`mushaf-line-crisp relative z-10 w-full px-1.5 flex items-baseline flex-nowrap whitespace-nowrap leading-[1.48] ${
                              isCentered ? 'justify-center gap-[0.34em]' : 'justify-between gap-[0.08em]'
                            } ${isActiveLine && canAcceptOffTrackJump ? 'cursor-pointer' : ''}`}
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
                                    if (suppressNextWordClickRef.current) {
                                      ev.stopPropagation();
                                      return;
                                    }
                                    if (isActiveLine && canAcceptOffTrackJump) {
                                      ev.stopPropagation();
                                      acceptOffTrackJump();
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
            } relative hover:!opacity-100 shrink-0 h-10 px-3 bg-[#EFE2C1]/92 border-t border-[#B89452]/45 flex items-center justify-center gap-3`}
          >
            {displayedPage < 604 && nextPagePreview && (
              <div
                style={{
                  fontFamily: MUSHAF_FONT_FAMILY,
                  opacity: isNearPageEnd ? 0.95 : 0.45,
                  transition: 'opacity 300ms ease',
                }}
                title={`أول الصفحة ${nextPagePreview.page}${nextPagePreview.surahName ? ` — سورة ${nextPagePreview.surahName}` : ''}`}
                className="pointer-events-none absolute right-7 top-1/2 -translate-y-1/2 max-w-[115px] truncate text-[13px] text-[#52390D] select-none flex items-center gap-1"
              >
                <span>{formatUthmaniForKfgqpc(nextPagePreview.wordsText)}</span>
                <span className="text-[#8A6520]/80 text-[10px]">←</span>
              </div>
            )}

            <button
              type="button"
              disabled={displayedPage <= 1}
              onClick={() => peekPage(displayedPage - 1)}
              title="الصفحة السابقة"
              className="hud-no-drag p-1.5 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
            >
              <ChevronRight size={15} />
            </button>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                commitFooterPageEdit();
                pageInputRef.current?.blur();
              }}
              className="hud-no-drag flex items-center"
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
                className="w-16 text-center bg-transparent border-none text-[19px] leading-none font-bold tracking-wide text-[#3B2609] tabular-nums focus:outline-none cursor-pointer selection:bg-[#B89452]/30"
              />
            </form>

            <button
              type="button"
              disabled={displayedPage >= 604}
              onClick={() => peekPage(displayedPage + 1)}
              title="الصفحة التالية"
              className="hud-no-drag p-1.5 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
            >
              <ChevronLeft size={15} />
            </button>
          </div>
        </div>

        {/* Easy 22x22 Corner Resize Handles (preserve Mushaf aspect ratio smoothly) */}
        <div
          onPointerDown={(e) => startCornerResize('bottom-right', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute bottom-0 right-0 z-30 w-6 h-6 cursor-nwse-resize flex items-end justify-end p-1"
        >
          <span className="block w-3 h-3 border-r-2 border-b-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-br transition-colors" />
        </div>
        <div
          onPointerDown={(e) => startCornerResize('bottom-left', e)}
          title="اسحب لتغيير الحجم"
          style={{ opacity: chromeOpacity }}
          className="hud-no-drag group absolute bottom-0 left-0 z-30 w-6 h-6 cursor-nesw-resize flex items-end justify-start p-1"
        >
          <span className="block w-3 h-3 border-l-2 border-b-2 border-[#8A6520]/45 group-hover:border-[#8A6520] rounded-bl transition-colors" />
        </div>
      </div>
    </div>
  );
}
