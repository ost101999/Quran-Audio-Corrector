import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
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

interface TrackerMistake {
  id: string;
  type: 'skipped' | 'wrong_word' | 'mutashabihat_jump';
  surah: number;
  ayah: number;
  wordIdx: number;
  page: number;
  flatIdx: number;
  expectedWord: string;
  heardText: string;
  timestampMs: number;
  dismissed: boolean;
}

interface TrackerPosition {
  locked: boolean;
  cursorIdx: number;
  page: number;
  surah: number;
  ayah: number;
  wordIdx: number;
  uthmaniWord: string;
  mistakes: TrackerMistake[];
}

interface TrackerSnapshotState {
  active: boolean;
  asrStatus: { state: string; device: string; loadMs: number; error?: string };
  student: { id: string; name: string; sourcePdfPath: string };
  position: TrackerPosition;
}

function toHindiDigits(val: number | string): string {
  return String(val ?? '').replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);
}

export default function TrackerMushafView() {
  const [trackerState, setTrackerState] = useState<TrackerSnapshotState | null>(null);
  const [surahs, setSurahs] = useState<SurahMeta[]>([]);
  const [displayedPage, setDisplayedPage] = useState<number>(1);
  const [pageAyahs, setPageAyahs] = useState<PageAyah[]>([]);
  const [pageInput, setPageInput] = useState<string>('1');
  const [alertFlash, setAlertFlash] = useState<boolean>(false);
  const [showMistakeDrawer, setShowMistakeDrawer] = useState<boolean>(false);

  const activeWordRef = useRef<HTMLSpanElement | null>(null);
  const pageBodyRef = useRef<HTMLDivElement | null>(null);
  const lastTrackedCursorRef = useRef<number>(-1);
  const loadedPageRef = useRef<number>(0);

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
    } catch { /* ignore */ }
  }, []);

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
      void loadPage(targetPage);
    }).catch(() => {});

    const unsubState = api.onTrackerState?.((st) => {
      if (!alive || !st) return;
      setTrackerState(st);
      const nextCursor = st.position?.cursorIdx ?? -1;
      const nextPage = st.position?.page || 1;
      if (nextCursor !== lastTrackedCursorRef.current || nextPage !== loadedPageRef.current) {
        lastTrackedCursorRef.current = nextCursor;
        if (nextPage !== loadedPageRef.current) {
          void loadPage(nextPage);
        }
      }
    });

    const unsubAlert = api.onTrackerMistakeAlert?.(() => {
      if (!alive) return;
      setAlertFlash(true);
      window.setTimeout(() => {
        if (alive) setAlertFlash(false);
      }, 1500);
    });

    return () => {
      alive = false;
      if (unsubState) unsubState();
      if (unsubAlert) unsubAlert();
    };
  }, [loadPage]);

  // Auto-scroll smoothly inside Mushaf viewport to keep active tracked word centered
  useEffect(() => {
    if (!trackerState?.position?.locked) return;
    if (trackerState.position.page !== displayedPage) return;
    const el = activeWordRef.current;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }
  }, [trackerState?.position?.cursorIdx, trackerState?.position?.locked, trackerState?.position?.page, displayedPage, pageAyahs.length]);

  const activeMistakes = trackerState?.position?.mistakes || [];
  const mistakeByFlatIdx = useMemo(() => {
    const m = new Map<number, TrackerMistake>();
    for (const err of activeMistakes) {
      if (!err.dismissed) m.set(err.flatIdx, err);
    }
    return m;
  }, [activeMistakes]);

  const surahNamesMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const s of surahs) m.set(s.id, s.name);
    return m;
  }, [surahs]);

  const pos = trackerState?.position;
  const asr = trackerState?.asrStatus;
  const isLocked = Boolean(pos?.locked);
  const currentSurah = pos?.surah || (pageAyahs[0]?.surah ?? 1);
  const isLoadingModel = asr?.state === 'starting' || asr?.state === 'loading' || asr?.state === 'downloading';
  const isReady = asr?.state === 'ready';

  const statusDotClass = alertFlash
    ? 'bg-rose-400 shadow-[0_0_12px_rgba(251,113,133,0.95)] scale-125'
    : isReady
      ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]'
      : isLoadingModel
        ? 'bg-amber-400 animate-pulse'
        : 'bg-rose-500';

  return (
    <div className="w-full h-full p-2.5">
      <div
        style={{
          boxShadow: alertFlash
            ? '0 16px 36px -8px rgba(244, 63, 94, 0.45), 0 0 24px -4px rgba(244, 63, 94, 0.35)'
            : '0 18px 40px -10px rgba(2, 6, 23, 0.8), 0 0 22px -6px rgba(16, 185, 129, 0.18)',
          background: 'linear-gradient(170deg, rgba(16, 24, 42, 0.97), rgba(9, 13, 24, 0.99))',
        }}
        className={`relative w-full h-full rounded-2xl backdrop-blur-md text-slate-100 border transition-colors duration-300 flex flex-col overflow-hidden ${
          alertFlash ? 'border-rose-400/75' : 'border-amber-400/20'
        }`}
      >
        {/* Top Control Bar */}
        <div className="shrink-0 px-3 py-2 bg-slate-950/75 border-b border-white/10 flex items-center justify-between gap-2">
          <div className="hud-drag flex items-center gap-1.5 cursor-grab min-w-0">
            <GripVertical size={14} className="text-slate-500 shrink-0" />
            <span className={`w-2 h-2 rounded-full shrink-0 transition-all duration-200 ${statusDotClass}`} />
            {isLoadingModel && (
              <span className="flex items-center gap-1 text-[10px] font-bold text-amber-300 shrink-0">
                <Loader2 size={11} className="animate-spin" />
                <span>{asr?.state === 'downloading' ? 'تحميل النموذج' : 'تجهيز'}</span>
              </span>
            )}
            {isReady && asr?.device && (
              <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-400/25 shrink-0">
                {asr.device}
              </span>
            )}
          </div>

          <div className="hud-no-drag flex items-center gap-1.5 flex-1 min-w-0 justify-end">
            <select
              value={currentSurah}
              onChange={(e) => {
                const sId = Number(e.target.value);
                void window.correctorAPI?.trackerSetSurah?.(sId);
              }}
              className="max-w-[118px] bg-white/10 hover:bg-white/15 text-[11px] font-bold text-amber-100 rounded-lg py-1 px-2 truncate cursor-pointer focus:outline-none border border-white/10"
            >
              {surahs.map(s => (
                <option key={s.id} value={s.id} className="bg-slate-900 text-white">
                  {s.id}. {s.name}
                </option>
              ))}
            </select>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const p = Number(pageInput);
                if (Number.isInteger(p) && p >= 1 && p <= 604) {
                  void window.correctorAPI?.trackerSetPage?.(p);
                }
              }}
              className="shrink-0"
            >
              <input
                type="number"
                min={1}
                max={604}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => {
                  const p = Number(pageInput);
                  if (Number.isInteger(p) && p >= 1 && p <= 604 && p !== displayedPage) {
                    void window.correctorAPI?.trackerSetPage?.(p);
                  } else {
                    setPageInput(String(displayedPage));
                  }
                }}
                dir="ltr"
                title="رقم الصفحة"
                className="w-12 text-center bg-white/10 hover:bg-white/15 focus:bg-slate-800 text-[11px] font-mono font-bold text-slate-100 rounded-lg py-1 px-1 border border-white/10 focus:outline-none"
              />
            </form>

            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerSetAuto?.()}
              title="تتبع تلقائي"
              className={`p-1.5 rounded-lg transition-colors shrink-0 ${
                !isLocked
                  ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/40'
                  : 'bg-white/10 hover:bg-white/20 text-slate-300'
              }`}
            >
              <Compass size={13} />
            </button>

            <button
              type="button"
              onClick={() => setShowMistakeDrawer(v => !v)}
              title="سجل الأخطاء"
              className={`px-1.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition-colors shrink-0 ${
                activeMistakes.length > 0
                  ? 'bg-rose-500/25 text-rose-200 border border-rose-400/40'
                  : 'bg-white/10 text-slate-400'
              }`}
            >
              <AlertTriangle size={12} />
              <span>{activeMistakes.length}</span>
            </button>

            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerToggle?.()}
              title="إغلاق وحفظ التظليل"
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition-colors shrink-0"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Mistakes Drawer (Only shown when clicked) */}
        {showMistakeDrawer && (
          <div className="hud-no-drag hud-scroll shrink-0 max-h-36 overflow-y-auto bg-slate-950/95 border-b border-rose-400/25 p-2 space-y-1">
            {activeMistakes.length === 0 ? (
              <div className="text-center text-[11px] text-slate-400 py-2">٠</div>
            ) : (
              activeMistakes.map(err => (
                <div
                  key={err.id}
                  onClick={() => {
                    void loadPage(err.page);
                    setShowMistakeDrawer(false);
                  }}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-400/20 cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[10px] font-mono text-rose-300 shrink-0">
                      {surahNamesMap.get(err.surah) || err.surah} {toHindiDigits(err.ayah)}
                    </span>
                    <span className="text-xs font-bold text-rose-100 truncate">{err.expectedWord}</span>
                  </div>
                  <button
                    type="button"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      void window.correctorAPI?.trackerDismissMistake?.(err.id);
                    }}
                    className="p-0.5 rounded hover:bg-white/15 text-slate-400 hover:text-white shrink-0"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {/* Mushaf Page Display */}
        <div
          ref={pageBodyRef}
          dir="rtl"
          className="hud-no-drag hud-scroll flex-1 min-h-0 overflow-y-auto px-4 py-3"
        >
          <div className="rounded-xl border border-amber-400/20 bg-slate-950/45 px-4 py-3.5 shadow-inner">
            <div
              className="text-right text-[22px] leading-[2.25] select-text"
              style={{ fontFamily: '"Amiri Quran", "Scheherazade New", "Traditional Arabic", "Segoe UI", serif' }}
            >
              {pageAyahs.map((ay, idx) => {
                const showSurahBanner = ay.ayah === 1;
                const showBasmalah = ay.ayah === 1 && ay.surah !== 1 && ay.surah !== 9;
                return (
                  <span key={`${ay.surah}:${ay.ayah}:${idx}`}>
                    {showSurahBanner && (
                      <span className="block my-2.5 first:mt-0">
                        <span className="block text-center py-1 px-3 rounded-lg bg-gradient-to-r from-amber-500/10 via-amber-400/20 to-amber-500/10 border border-amber-400/30 text-amber-200 text-sm font-bold tracking-wide">
                          سورة {surahNamesMap.get(ay.surah) || ay.surah}
                        </span>
                        {showBasmalah && (
                          <span className="block text-center text-[19px] text-amber-100/90 mt-1.5 mb-1">
                            بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ
                          </span>
                        )}
                      </span>
                    )}

                    {ay.words.map((w, wPos) => {
                      if (w.isMark) {
                        return (
                          <span key={`m_${wPos}`} className="text-amber-300/80 mx-0.5">
                            {w.uthmani}{' '}
                          </span>
                        );
                      }

                      const flatIdx = w.flatIdx ?? -1;
                      const isCurrent = isLocked && pos?.cursorIdx === flatIdx;
                      const isPassed = isLocked && pos !== undefined && flatIdx >= 0 && flatIdx < pos.cursorIdx;
                      const mistake = flatIdx >= 0 ? mistakeByFlatIdx.get(flatIdx) : undefined;

                      return (
                        <span
                          key={`w_${flatIdx}_${wPos}`}
                          ref={isCurrent ? activeWordRef : undefined}
                          data-active-word={isCurrent ? '1' : undefined}
                          onClick={() => {
                            if (flatIdx >= 0) void window.correctorAPI?.trackerJumpToWord?.(flatIdx);
                          }}
                          className={`inline-block rounded-md px-0.5 mx-[1px] cursor-pointer transition-all duration-150 ${
                            isCurrent
                              ? 'bg-emerald-400/30 text-white ring-1 ring-emerald-300/85 shadow-[0_0_12px_rgba(52,211,153,0.45)]'
                              : mistake
                                ? 'bg-rose-500/30 text-rose-100 ring-1 ring-rose-400/75 underline decoration-rose-400 decoration-wavy'
                                : isPassed
                                  ? 'text-slate-100'
                                  : 'text-slate-300/80 hover:bg-white/10'
                          }`}
                        >
                          {w.uthmani}
                        </span>
                      );
                    })}{' '}
                    <span className="inline-block text-amber-300/85 text-[16px] mx-1 font-sans">
                      ﴿{toHindiDigits(ay.ayah)}﴾
                    </span>{' '}
                  </span>
                );
              })}
            </div>
          </div>
        </div>

        {/* Bottom Minimal Footer */}
        <div className="hud-no-drag shrink-0 h-9 px-3 bg-slate-950/80 border-t border-white/10 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={displayedPage <= 1}
              onClick={() => void loadPage(displayedPage - 1)}
              className="p-1 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-30 text-slate-200 transition-colors"
            >
              <ChevronRight size={14} />
            </button>
            <span className="text-[11px] font-bold text-slate-300 px-1.5 tabular-nums">
              {toHindiDigits(displayedPage)} / ٦٠٤
            </span>
            <button
              type="button"
              disabled={displayedPage >= 604}
              onClick={() => void loadPage(displayedPage + 1)}
              className="p-1 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-30 text-slate-200 transition-colors"
            >
              <ChevronLeft size={14} />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void window.correctorAPI?.trackerOpenReplay?.()}
            title="إسماع الطالب (G3)"
            className="px-2 py-1 rounded-lg bg-amber-400/15 hover:bg-amber-400/30 border border-amber-400/30 text-amber-200 flex items-center gap-1 text-[11px] font-bold transition-colors"
          >
            <AudioLines size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
