import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  ChevronLeft,
  ChevronRight,
  Compass,
  GripVertical,
  Loader2,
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
}

interface TrackerSnapshotState {
  active: boolean;
  trackingOnly?: boolean;
  asrStatus: { state: string; device: string; loadMs: number; error?: string };
  student: { id: string; name: string; sourcePdfPath: string };
  position: TrackerPosition;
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

  const activeWordRef = useRef<HTMLSpanElement | null>(null);
  const pageInputRef = useRef<HTMLInputElement | null>(null);
  const lastTrackedCursorRef = useRef<number>(-1);
  const latestTrackedPageRef = useRef<number>(1);
  const loadedPageRef = useRef<number>(0);
  const manualPeekUntilRef = useRef<number>(0);
  const peekTimerRef = useRef<number | null>(null);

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

    return () => {
      alive = false;
      if (peekTimerRef.current !== null) {
        window.clearTimeout(peekTimerRef.current);
        peekTimerRef.current = null;
      }
      if (unsubState) unsubState();
    };
  }, [loadPage]);

  // Keep active tracked word visible if viewport ever scrolls
  useEffect(() => {
    if (isPeeking) return;
    if (!trackerState?.position?.locked) return;
    if (trackerState.position.page !== displayedPage) return;
    const el = activeWordRef.current;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [isPeeking, trackerState?.position?.cursorIdx, trackerState?.position?.locked, trackerState?.position?.page, displayedPage, mushafLines.length]);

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
  const isLocked = Boolean(pos?.locked);
  const currentSurah = mushafLines[0]?.items?.[0]?.s ?? pageAyahs[0]?.surah ?? pos?.surah ?? 1;
  const headerSurahName = surahNamesMap.get(currentSurah) || '';
  const headerJuzName = useMemo(() => getJuzNameForPage(displayedPage), [displayedPage]);
  const isLoadingModel = asr?.state === 'starting' || asr?.state === 'loading' || asr?.state === 'downloading';
  const isReady = asr?.state === 'ready';
  const isIntroSpecialPage = displayedPage <= 2;

  const statusDotClass = isReady
    ? 'bg-emerald-600 shadow-[0_0_8px_rgba(5,150,105,0.75)]'
    : isLoadingModel
      ? 'bg-amber-500 animate-pulse'
      : 'bg-rose-600';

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
    <div className="w-full h-full p-2">
      <div
        style={{
          background: 'linear-gradient(180deg, #FBF5E6 0%, #F5EAD0 100%)',
          boxShadow: '0 18px 40px -12px rgba(27, 21, 14, 0.45)',
        }}
        className="relative w-full h-full rounded-2xl border border-[#B89452]/70 text-[#1B150E] flex flex-col overflow-hidden"
      >
        {/* Top Minimal Mushaf Control Bar */}
        <div
          dir="rtl"
          className="shrink-0 px-2.5 py-1.5 bg-[#EFE2C1]/90 border-b border-[#B89452]/45 flex items-center justify-between gap-1.5"
        >
          <div className="hud-drag flex items-center gap-1.5 cursor-grab min-w-0">
            <GripVertical size={14} className="text-[#8A6520]/70 shrink-0" />
            <span className={`w-2 h-2 rounded-full shrink-0 transition-all duration-200 ${statusDotClass}`} />
            {isLoadingModel && (
              <span className="flex items-center gap-1 text-[10px] font-bold text-[#7C5613] shrink-0">
                <Loader2 size={11} className="animate-spin" />
                <span>{asr?.state === 'downloading' ? 'تحميل' : 'تجهيز'}</span>
              </span>
            )}
            {isReady && asr?.device && (
              <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-emerald-700/15 text-emerald-900 border border-emerald-700/25 shrink-0">
                {asr.device}
              </span>
            )}
          </div>

          <div className="hud-no-drag flex items-center gap-1 flex-1 min-w-0 justify-end">
            <select
              value={currentSurah}
              onChange={(e) => {
                cancelPeek(false);
                const sId = Number(e.target.value);
                void window.correctorAPI?.trackerSetSurah?.(sId);
              }}
              className="max-w-[130px] bg-[#FDF9EE] hover:bg-white text-[11px] font-bold text-[#3B2A10] rounded-lg py-1 px-2 truncate cursor-pointer focus:outline-none border border-[#B89452]/55"
            >
              {surahs.map(s => (
                <option key={s.id} value={s.id} className="bg-[#FBF5E6] text-[#1B150E]">
                  {s.id}. {s.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => {
                cancelPeek(false);
                void window.correctorAPI?.trackerSetAuto?.();
              }}
              title="تتبع تلقائي"
              className={`p-1.5 rounded-lg transition-colors shrink-0 border ${
                !isLocked
                  ? 'bg-emerald-700/20 text-emerald-900 border-emerald-700/45'
                  : 'bg-[#FDF9EE]/80 hover:bg-white text-[#5C4520] border-[#B89452]/40'
              }`}
            >
              <Compass size={13} />
            </button>

            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerOpenReplay?.()}
              title="إسماع الطالب (G3)"
              className="p-1.5 rounded-lg bg-[#FDF9EE]/80 hover:bg-white border border-[#B89452]/45 text-[#7C5613] transition-colors shrink-0"
            >
              <AudioLines size={13} />
            </button>

            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerToggle?.()}
              title="إغلاق"
              className="p-1.5 rounded-lg hover:bg-[#B89452]/20 text-[#5C4520] hover:text-[#1B150E] transition-colors shrink-0"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Authentic 15-Line Madinah Mushaf Page Frame */}
        <div dir="rtl" className="hud-no-drag flex-1 min-h-0 px-2.5 py-2 flex flex-col">
          <div className="flex-1 min-h-0 rounded-xl border-2 border-[#B89452]/65 p-1 bg-[#FDF9EE]/85 shadow-inner flex flex-col">
            <div className="flex-1 min-h-0 rounded-lg border border-[#D1B47A]/60 px-3 py-2 flex flex-col overflow-hidden">
              {/* Top Mushaf Running Header */}
              <div className="shrink-0 flex items-center justify-between text-[13px] font-bold text-[#7A591D] border-b border-[#D1B47A]/55 pb-1 mb-1.5">
                <span style={{ fontFamily: '"KFGQPC Uthmanic Script HAFS", "Traditional Arabic", serif' }}>
                  سُورَةُ {headerSurahName}
                </span>
                <span style={{ fontFamily: '"KFGQPC Uthmanic Script HAFS", "Traditional Arabic", serif' }}>
                  الجُزْءُ {headerJuzName}
                </span>
              </div>

              {mushafLines.length > 0 ? (
                <div
                  className={`flex-1 min-h-0 flex flex-col overflow-y-auto hud-scroll ${
                    isIntroSpecialPage ? 'justify-center gap-1.5 py-2' : 'justify-between'
                  }`}
                >
                  {mushafLines.map((ln) => {
                    const startingSurahs = surahStartByLine.get(ln.l) || [];
                    const isShortCentered = isIntroSpecialPage || ln.items.length <= 3;
                    const wordCountOnLine = ln.items.filter(x => x.kind === 'word').length;
                    const lineFontSize = isIntroSpecialPage
                      ? 'clamp(17px, 4.4vw, 22px)'
                      : wordCountOnLine >= 11
                        ? 'clamp(13px, 3.3vw, 16.5px)'
                        : wordCountOnLine >= 9
                          ? 'clamp(14px, 3.65vw, 18px)'
                          : 'clamp(15px, 3.9vw, 19.5px)';

                    return (
                      <Fragment key={`ln_${ln.l}`}>
                        {startingSurahs.map((sId) => {
                          const showBasmalah = sId !== 1 && sId !== 9;
                          return (
                            <div key={`sh_${ln.l}_${sId}`} className="shrink-0 my-0.5 text-center">
                              <div
                                className="w-full py-0.5 px-2.5 rounded-md border border-[#B89452]/75 text-[#52390D] text-[14px] font-bold shadow-sm"
                                style={{
                                  background: 'linear-gradient(90deg, rgba(184,148,82,0.12), rgba(16,185,129,0.12), rgba(184,148,82,0.22), rgba(16,185,129,0.12), rgba(184,148,82,0.12))',
                                  fontFamily: '"KFGQPC Uthmanic Script HAFS", "Traditional Arabic", serif',
                                }}
                              >
                                سُورَةُ {surahNamesMap.get(sId) || sId}
                              </div>
                              {showBasmalah && (
                                <div
                                  className="text-center text-[17px] text-[#2B1F0B] leading-[1.45] mt-0.5"
                                  style={{ fontFamily: '"KFGQPC Uthmanic Script HAFS", "Traditional Arabic", serif' }}
                                >
                                  {formatUthmaniForKfgqpc('بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ')}
                                </div>
                              )}
                            </div>
                          );
                        })}

                        <div
                          className={`w-full flex items-baseline flex-nowrap whitespace-nowrap leading-[1.45] ${
                            isShortCentered ? 'justify-center gap-2' : 'justify-between gap-0.5'
                          }`}
                          style={{
                            fontFamily: '"KFGQPC Uthmanic Script HAFS", "UthmanicHafs1 Ver18", "Traditional Arabic", serif',
                            fontSize: lineFontSize,
                            fontFeatureSettings: '"liga" 1, "calt" 1',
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
                            const isCurrent = isLocked && pos?.cursorIdx === flatIdx;
                            const isPassed = isLocked && pos !== undefined && flatIdx >= 0 && flatIdx < pos.cursorIdx;

                            return (
                              <span
                                key={`w_${ln.l}_${flatIdx}_${idx}`}
                                ref={isCurrent ? activeWordRef : undefined}
                                data-active-word={isCurrent ? '1' : undefined}
                                onClick={() => {
                                  cancelPeek(false);
                                  if (flatIdx >= 0) void window.correctorAPI?.trackerJumpToWord?.(flatIdx);
                                }}
                                className={`inline-block cursor-pointer transition-colors duration-150 ${
                                  isCurrent
                                    ? 'bg-emerald-600/25 text-[#064E3B] rounded px-0.5 shadow-[0_0_0_1px_rgba(5,150,105,0.55)]'
                                    : isPassed
                                      ? 'text-[#1B150E]'
                                      : 'text-[#2C2318]/90 hover:bg-[#B89452]/15 rounded'
                                }`}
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

        {/* Bottom Classic Editable Page Number Footer */}
        <div
          dir="rtl"
          className="hud-no-drag shrink-0 h-8 px-3 bg-[#EFE2C1]/90 border-t border-[#B89452]/45 flex items-center justify-center gap-2.5"
        >
          <button
            type="button"
            disabled={displayedPage <= 1}
            onClick={() => peekPage(displayedPage - 1)}
            title="الصفحة السابقة"
            className="p-1 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
          >
            <ChevronRight size={14} />
          </button>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              commitFooterPageEdit();
              pageInputRef.current?.blur();
            }}
            className="flex items-center"
          >
            <input
              ref={pageInputRef}
              type="text"
              inputMode="numeric"
              value={editingPage ? pageInput : toHindiDigits(displayedPage)}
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
              style={{ fontFamily: '"KFGQPC Uthmanic Script HAFS", "Traditional Arabic", serif' }}
              className="w-11 text-center bg-transparent border-none text-[13px] font-bold text-[#52390D] tabular-nums focus:outline-none cursor-pointer selection:bg-[#B89452]/30"
            />
          </form>

          <button
            type="button"
            disabled={displayedPage >= 604}
            onClick={() => peekPage(displayedPage + 1)}
            title="الصفحة التالية"
            className="p-1 rounded-lg bg-[#FDF9EE]/80 hover:bg-white disabled:opacity-35 text-[#5C4520] border border-[#B89452]/40 transition-colors"
          >
            <ChevronLeft size={14} />
          </button>

          {isPeeking && displayedPage !== latestTrackedPageRef.current && (
            <button
              type="button"
              onClick={() => cancelPeek(true)}
              title="العودة لصفحة القراءة الحالية"
              className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-700/20 hover:bg-emerald-700/30 text-emerald-950 border border-emerald-700/40 transition-colors"
            >
              رجوع
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
