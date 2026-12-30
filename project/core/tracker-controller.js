const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createQuranAsrBridge } = require('./quran-asr-bridge');
const { writeMistakesToPdf, computeWordPageLocation } = require('./pdf-mistake-writer');
const { MUSHAF_620_PAGE_STARTS, MUSHAF_620_FRAME, QURAN_AYAH_CHAR_LENGTHS, getPageVerseCoverage620 } = require('./mushaf-crop-data');

function unpackAsarPath(p) {
    return String(p || '').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
}

function syncWordIndexPagesWithMushafLines(wordIndex, quranPageLines) {
    if (!wordIndex?.words?.length || !Array.isArray(quranPageLines?.pages)) return;
    const resolveWordFlatIdx = (surahId, ayahNum, wordOrd) => {
        const start = wordIndex.ayahStartIdx.get(`${surahId}:${ayahNum}`);
        if (start == null) return null;
        let flat = start;
        const target = start + wordOrd;
        while (
            flat < target &&
            flat + 1 < wordIndex.words.length &&
            wordIndex.words[flat + 1].surah === surahId &&
            wordIndex.words[flat + 1].ayah === ayahNum
        ) {
            flat++;
        }
        return flat;
    };

    for (let i = 0; i < quranPageLines.pages.length; i++) {
        const pageObj = quranPageLines.pages[i];
        const pageNum = Number(pageObj?.page) || (i + 1);
        for (const ln of (pageObj?.lines || [])) {
            for (const it of (ln?.items || [])) {
                if (it.e !== undefined || it.m) continue;
                const flat = resolveWordFlatIdx(it.s, it.a, Number(it.w) || 0);
                if (flat != null && wordIndex.words[flat]?.surah === it.s && wordIndex.words[flat]?.ayah === it.a) {
                    wordIndex.words[flat].page = pageNum;
                }
            }
        }
    }

    wordIndex.pageStartIdx.clear();
    for (const w of wordIndex.words) {
        if (!wordIndex.pageStartIdx.has(w.page)) {
            wordIndex.pageStartIdx.set(w.page, w.idx);
        }
    }
}

function pcm16HasSpeech(bytes, threshold = 0.0014) {
    if (!bytes || bytes.length < 320) return false;
    const sampleCount = Math.floor(bytes.length / 2);
    let sumSq = 0;
    const step = Math.max(1, Math.floor(sampleCount / 400));
    let count = 0;
    for (let i = 0; i < sampleCount; i += step) {
        const lo = bytes[i * 2];
        const hi = bytes[i * 2 + 1];
        let val = (hi << 8) | lo;
        if (val & 0x8000) val -= 0x10000;
        const f = val / 32768.0;
        sumSq += f * f;
        count++;
    }
    return count > 0 && Math.sqrt(sumSq / count) >= threshold;
}

function createTrackerController({
    baseDir,
    userDataDir,
    onStateChange,
    onMistakeAlert,
    onSaveReport,
    beforePdfWrite,
}) {
    // Flip to false when ready to re-enable mistake alerts and PDF annotation writing
    const TRACKING_ONLY_MODE = true;
    const WINDOW_BYTES = 24000 * 2 * 3.4; // 3.4 seconds @ 24kHz mono PCM16
    const EXTENDED_WINDOW_BYTES = 24000 * 2 * 4.0; // widen to 4.0s when waiting > 4.5s for clear phrase anchor
    const MAX_RING_BYTES = 24000 * 2 * 4.6;
    const DEBUG_LOG_MAX_BYTES = 100 * 1024;
    const resolvedDataDir = userDataDir || process.env.QAC_DATA_DIR || (
        process.platform === 'win32'
            ? path.join(process.env.APPDATA || os.homedir(), 'quran-audio-corrector')
            : process.platform === 'darwin'
                ? path.join(os.homedir(), 'Library', 'Application Support', 'quran-audio-corrector')
                : path.join(os.homedir(), '.quran-audio-corrector')
    );
    const debugLogPath = path.join(resolvedDataDir, 'tracker-debug.log');

    let quranData = null;
    let quranPageLines = null;
    let wordIndex = null;
    let trackerEngineMod = null;
    let session = null;
    let asrBridge = null;

    let active = false;
    let currentStudent = { id: '', name: '', sourcePdfPath: '' };
    let lastTrackedMushafKey = '';
    const lastCursorByMushaf = new Map(); // normalized mushafKey -> { cursorIdx, page }
    let asrStatus = { state: 'stopped', device: '', loadMs: 0, error: '' };
    let ringChunks = [];
    let ringByteLen = 0;
    let pollTimer = null;
    let followupTimer = null;
    let lastSpeechChunkAt = 0;
    let lastSubmittedAt = 0;
    let sessionStartedAt = 0;
    let lastProgressAtMs = 0;
    let lastTelemetryKey = '';
    let lastHeardText = '';
    let lastSilentLogAt = 0;

    const appendDebugLog = (event, details = {}) => {
        try {
            fs.mkdirSync(resolvedDataDir, { recursive: true });
            if (fs.existsSync(debugLogPath)) {
                const st = fs.statSync(debugLogPath);
                if (st.size > DEBUG_LOG_MAX_BYTES) {
                    const buf = fs.readFileSync(debugLogPath);
                    const tail = buf.subarray(Math.max(0, buf.length - 40 * 1024)).toString('utf8');
                    const nl = tail.indexOf('\n');
                    fs.writeFileSync(debugLogPath, nl >= 0 ? tail.slice(nl + 1) : tail, 'utf8');
                }
            }
            const stamp = new Date().toISOString();
            fs.appendFileSync(debugLogPath, `${stamp} [${event}] ${JSON.stringify(details)}\n`, 'utf8');
        } catch {
            // Never let diagnostic logging disrupt tracking
        }
    };

    const ensureDataAndEngine = async () => {
        if (!quranData) {
            const jsonPath = unpackAsarPath(path.join(baseDir, 'core', 'quran-pages.json'));
            quranData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        }
        if (!quranPageLines) {
            try {
                const linesPath = unpackAsarPath(path.join(baseDir, 'core', 'quran-page-lines.json'));
                if (fs.existsSync(linesPath)) {
                    quranPageLines = JSON.parse(fs.readFileSync(linesPath, 'utf8'));
                }
            } catch {
                quranPageLines = null;
            }
        }
        if (!trackerEngineMod) {
            const engPath = unpackAsarPath(path.join(baseDir, 'core', 'quran-tracker-engine.mjs'));
            trackerEngineMod = await import(pathToFileURL(engPath).href);
        }
        if (!wordIndex) {
            wordIndex = trackerEngineMod.buildQuranWordIndex(quranData);
            syncWordIndexPagesWithMushafLines(wordIndex, quranPageLines);
        }
    };

    const computeTelemetry = (pos, now = Date.now()) => {
        const receivingSpeech = Boolean(active && lastSpeechChunkAt > 0 && (now - lastSpeechChunkAt) <= 4500);
        const isResyncing = Boolean(
            active &&
            pos.locked &&
            !pos.offTrack &&
            receivingSpeech &&
            lastProgressAtMs > 0 &&
            (now - lastProgressAtMs) >= 12000
        );
        const waitingForSpeech = Boolean(
            active &&
            pos.locked &&
            !pos.offTrack &&
            !receivingSpeech &&
            ((lastSpeechChunkAt > 0 && (now - lastSpeechChunkAt) > 7000) ||
             (lastSpeechChunkAt === 0 && sessionStartedAt > 0 && (now - sessionStartedAt) > 7000))
        );
        return {
            receivingSpeech,
            isResyncing,
            waitingForSpeech,
            offTrackPage: pos.offTrack ? (pos.offTrackPage ?? null) : null,
            lastHeardText,
        };
    };

    const computeMushaf620Display = (pos) => {
        if (!pos || !pos.locked || !pos.surah || !pos.ayah) {
            return { mushaf620Page: null, mushaf620YFrac: null };
        }
        try {
            const loc = computeWordPageLocation({
                surah: pos.surah,
                ayah: pos.ayah,
                wordIdx: pos.wordIdx || 0,
                totalWordsInAyah: pos.totalWordsInAyah || 1,
                totalSourcePages: 620,
            });
            const stdPage = loc.stdPage || pos.page || 1;
            let yFrac = (Number(loc.yPercent) || 50) / 100;
            const cov = getPageVerseCoverage620(stdPage);
            const seg = cov?.segments?.find(sg => sg.surah === pos.surah);
            const lineH = MUSHAF_620_FRAME.lineHeightFrac || 0.061226;
            if (seg && seg.textBotFrac > seg.textTopFrac) {
                const segH = seg.textBotFrac - seg.textTopFrac;
                const slotCount = Math.max(1, Math.round(segH / lineH));
                const slotH = segH / slotCount;
                const rel = Math.max(0, Math.min(segH - 0.0001, yFrac - seg.textTopFrac));
                const slotIdx = Math.max(0, Math.min(slotCount - 1, Math.floor(rel / slotH)));
                yFrac = seg.textTopFrac + (slotIdx + 0.5) * slotH;
            }
            return {
                mushaf620Page: stdPage,
                mushaf620YFrac: Number(yFrac.toFixed(5)),
            };
        } catch {
            return { mushaf620Page: null, mushaf620YFrac: null };
        }
    };

    const getSnapshotState = () => {
        const rawPos = session ? session.getPositionState() : {
            locked: false,
            cursorIdx: 0,
            page: 1,
            surah: 1,
            ayah: 1,
            wordIdx: 0,
            totalWordsInAyah: 1,
            uthmaniWord: '',
            offTrack: false,
            offTrackTargetIdx: null,
            offTrackPage: null,
            mistakes: [],
        };
        const pos = { ...rawPos, ...computeMushaf620Display(rawPos) };
        return {
            active,
            trackingOnly: TRACKING_ONLY_MODE,
            asrStatus: { ...asrStatus },
            student: { ...currentStudent },
            telemetry: computeTelemetry(pos),
            position: TRACKING_ONLY_MODE ? { ...pos, mistakes: [] } : pos,
        };
    };

    const emitState = () => {
        const snap = getSnapshotState();
        const t = snap.telemetry;
        lastTelemetryKey = `${t.receivingSpeech ? 1 : 0}${t.isResyncing ? 1 : 0}${t.waitingForSpeech ? 1 : 0}`;
        if (onStateChange) onStateChange(snap);
    };

    const clearAudioRing = () => {
        ringChunks = [];
        ringByteLen = 0;
        lastSpeechChunkAt = 0;
        lastSubmittedAt = 0;
        if (followupTimer) {
            clearTimeout(followupTimer);
            followupTimer = null;
        }
    };

    const getRecentWindowBytes = (maxBytes = WINDOW_BYTES) => {
        if (ringByteLen === 0) return null;
        const merged = Buffer.concat(ringChunks, ringByteLen);
        if (merged.length <= maxBytes) return merged;
        return merged.subarray(merged.length - maxBytes);
    };

    const runAsrCycle = () => {
        if (!active || !session) return;
        const pos = session.getPositionState();
        const t = computeTelemetry(pos);
        const key = `${t.receivingSpeech ? 1 : 0}${t.isResyncing ? 1 : 0}${t.waitingForSpeech ? 1 : 0}`;
        if (key !== lastTelemetryKey) {
            emitState();
        }
        if (!asrBridge || !asrBridge.isReady() || asrBridge.isBusy()) return;
        if (lastSpeechChunkAt === 0 || lastSpeechChunkAt <= lastSubmittedAt - 150) return;

        // Keep a full 3.4s window (expanding to 4.0s when delayed >= 4.5s) instead of shrinking,
        // so Whisper always receives a complete multi-word phrase for reliable location locking.
        const useExtended = Boolean(
            pos.locked &&
            !pos.offTrack &&
            t.receivingSpeech &&
            lastProgressAtMs > 0 &&
            (Date.now() - lastProgressAtMs) >= 4500
        );
        const winBytes = getRecentWindowBytes(useExtended ? EXTENDED_WINDOW_BYTES : WINDOW_BYTES);
        if (!winBytes || winBytes.length < 24000 * 2 * 0.6) return;

        lastSubmittedAt = Date.now();
        asrBridge.submitAudioWindow({
            pcm16Bytes: winBytes,
            sampleRate: 24000,
            prompt: '',
        });
    };

    const normalizeMushafKey = (mushafKey, student) => {
        const raw = String(student?.sourcePdfPath || mushafKey || student?.id || student?.name || '')
            .trim()
            .toLowerCase();
        return raw.replace(/\\/g, '/');
    };

    const createSession = (extraOpts = {}) => new trackerEngineMod.QuranTrackerSession(wordIndex, {
        ...extraOpts,
        trackingOnly: TRACKING_ONLY_MODE,
    });

    const start = async ({ student, mushafKey, startPage, startSurah } = {}) => {
        await ensureDataAndEngine();
        if (student) {
            currentStudent = {
                id: student.id || '',
                name: student.name || '',
                sourcePdfPath: student.sourcePdfPath || '',
            };
        }

        const nextKey = normalizeMushafKey(mushafKey, student || currentStudent);
        const isDifferentMushaf = Boolean(nextKey && lastTrackedMushafKey && nextKey !== lastTrackedMushafKey);
        if (isDifferentMushaf && session && lastTrackedMushafKey) {
            const prevPos = session.getPositionState?.();
            if (prevPos?.locked && Number.isInteger(prevPos.cursorIdx) && prevPos.cursorIdx >= 0) {
                lastCursorByMushaf.set(lastTrackedMushafKey, {
                    cursorIdx: prevPos.cursorIdx,
                    page: prevPos.page || 1,
                });
            }
        }
        if (!session || isDifferentMushaf || Number.isInteger(startPage) || Number.isInteger(startSurah)) {
            session = createSession({
                startPage: Number.isInteger(startPage) ? startPage : undefined,
                startSurah: Number.isInteger(startSurah) ? startSurah : undefined,
            });
            if (!Number.isInteger(startPage) && !Number.isInteger(startSurah) && nextKey && lastCursorByMushaf.has(nextKey)) {
                const saved = lastCursorByMushaf.get(nextKey);
                if (saved && Number.isInteger(saved.cursorIdx) && saved.cursorIdx >= 0) {
                    session.jumpToWordIdx(saved.cursorIdx, true, false);
                }
            }
        } else {
            session.prepareResume?.();
        }
        if (nextKey) {
            lastTrackedMushafKey = nextKey;
        }

        clearAudioRing();
        active = true;
        sessionStartedAt = Date.now();
        lastProgressAtMs = sessionStartedAt;
        lastHeardText = '';
        appendDebugLog('start', {
            student: currentStudent.name || '',
            mushafKey: nextKey || '',
            resumedLocked: Boolean(session?.locked),
        });

        if (!asrBridge) {
            asrBridge = createQuranAsrBridge({
                baseDir,
                onStatus: (st) => {
                    asrStatus = st;
                    appendDebugLog('asr-status', { state: st.state, device: st.device || '', loadMs: st.loadMs || 0 });
                    emitState();
                },
                onTranscript: (tr) => {
                    const now = Date.now();
                    if (active && session && !tr.silent && tr.text) {
                        const cleanText = String(tr.text).trim();
                        lastHeardText = cleanText.length > 90 ? cleanText.slice(0, 90) + '…' : cleanText;
                        const prevState = session.getPositionState();
                        const res = session.processTranscript(cleanText, now);
                        if (
                            res.matched ||
                            res.state?.cursorIdx !== prevState.cursorIdx ||
                            res.state?.offTrack !== prevState.offTrack
                        ) {
                            lastProgressAtMs = now;
                        }
                        appendDebugLog('transcript', {
                            rms: tr.rms,
                            inferMs: tr.inferMs,
                            matched: Boolean(res.matched),
                            locked: Boolean(res.state?.locked),
                            page: res.state?.page,
                            pos: `${res.state?.surah}:${res.state?.ayah}`,
                            offTrack: Boolean(res.state?.offTrack),
                            text: cleanText,
                        });
                        emitState();
                        if (!TRACKING_ONLY_MODE && res.newMistake && onMistakeAlert) {
                            onMistakeAlert(res.newMistake, getSnapshotState());
                        }
                    } else if (active && (tr.silent || !tr.text) && now - lastSilentLogAt >= 5000) {
                        lastSilentLogAt = now;
                        appendDebugLog('silent-or-empty', { rms: tr.rms || 0, inferMs: tr.inferMs || 0 });
                    }
                    if (active && lastSpeechChunkAt > lastSubmittedAt + 40) {
                        if (followupTimer) clearTimeout(followupTimer);
                        followupTimer = setTimeout(() => {
                            followupTimer = null;
                            runAsrCycle();
                        }, 260);
                    }
                },
                onError: (err) => {
                    if (err?.message) {
                        asrStatus = { ...asrStatus, error: String(err.message) };
                    }
                    emitState();
                },
            });
        }

        asrBridge.start();
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(runAsrCycle, 220);
        emitState();
        return getSnapshotState();
    };

    const stop = async ({ saveToPdf = true } = {}) => {
        const wasActive = active;
        active = false;
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        if (followupTimer) {
            clearTimeout(followupTimer);
            followupTimer = null;
        }
        if (asrBridge) {
            asrBridge.stop();
        }
        clearAudioRing();

        if (session && lastTrackedMushafKey) {
            const curPos = session.getPositionState?.();
            if (curPos?.locked && Number.isInteger(curPos.cursorIdx) && curPos.cursorIdx >= 0) {
                lastCursorByMushaf.set(lastTrackedMushafKey, {
                    cursorIdx: curPos.cursorIdx,
                    page: curPos.page || 1,
                });
            }
        }

        let saveResult = { ok: true, written: 0 };
        if (!TRACKING_ONLY_MODE && wasActive && saveToPdf && session && currentStudent.sourcePdfPath) {
            const activeMistakes = session.getActiveMistakes();
            if (activeMistakes.length > 0) {
                try {
                    if (beforePdfWrite) {
                        await beforePdfWrite(currentStudent.sourcePdfPath);
                    }
                    saveResult = await writeMistakesToPdf({
                        sourcePdfPath: currentStudent.sourcePdfPath,
                        mistakes: activeMistakes,
                    });
                } catch (err) {
                    saveResult = { ok: false, written: 0, error: err?.message || 'تعذر حفظ التظليل' };
                }
                if (onSaveReport) onSaveReport(saveResult, activeMistakes);
            }
        }

        emitState();
        return { state: getSnapshotState(), saveResult };
    };

    const pushAudioChunk = (chunkBytes) => {
        if (!active || !chunkBytes || chunkBytes.length === 0) return;
        const buf = Buffer.isBuffer(chunkBytes) ? Buffer.from(chunkBytes) : Buffer.from(chunkBytes);
        ringChunks.push(buf);
        ringByteLen += buf.length;

        while (ringByteLen > MAX_RING_BYTES && ringChunks.length > 1) {
            const dropped = ringChunks.shift();
            ringByteLen -= dropped.length;
        }

        if (pcm16HasSpeech(buf)) {
            lastSpeechChunkAt = Date.now();
        }
    };

    const updateStudent = (student) => {
        currentStudent = {
            id: student?.id || '',
            name: student?.name || '',
            sourcePdfPath: student?.sourcePdfPath || '',
        };
        const newKey = normalizeMushafKey('', currentStudent);
        // Never destroy the cached tracking session during background polling or HUD summon;
        // start() handles switching/resuming explicitly when G2 reopens, preserving last tracked page.
        if (!lastTrackedMushafKey && newKey) {
            lastTrackedMushafKey = newKey;
        }
        if (active) emitState();
    };

    const getSurahs = async () => {
        await ensureDataAndEngine();
        return quranData.surahs;
    };

    const getPage = async (pageNum) => {
        await ensureDataAndEngine();
        const p = Math.max(1, Math.min(604, Math.trunc(Number(pageNum) || 1)));
        const pageData = quranData.pages[p - 1];
        const firstWordIdx = wordIndex.pageStartIdx.get(p) ?? 0;
        let runningFlat = firstWordIdx;
        const ayahsWithWords = pageData.ayahs.map(a => {
            const tokens = String(a.t || '').trim().split(/\s+/).filter(Boolean);
            const words = [];
            for (const uthmani of tokens) {
                const isWord = Boolean(trackerEngineMod.normalizeArabicToken(uthmani));
                if (isWord && runningFlat < wordIndex.words.length) {
                    const entry = wordIndex.words[runningFlat];
                    words.push({
                        uthmani,
                        wIdx: entry.wordIdx,
                        flatIdx: entry.idx,
                        isMark: false,
                    });
                    runningFlat++;
                } else {
                    words.push({
                        uthmani,
                        wIdx: -1,
                        flatIdx: null,
                        isMark: true,
                    });
                }
            }
            return {
                surah: a.s,
                ayah: a.a,
                words,
            };
        });
        const pageLinesObj = quranPageLines?.pages?.[p - 1] || null;
        const resolveWordFlatIdx = (surahId, ayahNum, wordOrd) => {
            const start = wordIndex.ayahStartIdx.get(`${surahId}:${ayahNum}`);
            if (start == null) return null;
            let flat = start;
            const target = start + wordOrd;
            while (
                flat < target &&
                flat + 1 < wordIndex.words.length &&
                wordIndex.words[flat + 1].surah === surahId &&
                wordIndex.words[flat + 1].ayah === ayahNum
            ) {
                flat++;
            }
            return flat;
        };

        const mushafLines = pageLinesObj
            ? (pageLinesObj.lines || []).map(ln => ({
                l: ln.l,
                items: (ln.items || []).map(it => {
                    if (it.e !== undefined) {
                        return { kind: 'end', e: it.e, s: it.s, a: it.a };
                    }
                    if (it.m) {
                        return { kind: 'mark', t: it.t, s: it.s, a: it.a };
                    }
                    return {
                        kind: 'word',
                        t: it.t,
                        s: it.s,
                        a: it.a,
                        flatIdx: resolveWordFlatIdx(it.s, it.a, Number(it.w) || 0),
                    };
                }),
            }))
            : [];

        let prevPagePreview = null;
        if (p > 1) {
            const prevPageObj = quranPageLines?.pages?.[p - 2] || null;
            const prevLines = prevPageObj?.lines || [];
            const lastLn = prevLines.length > 0 ? prevLines[prevLines.length - 1] : null;
            const wordItems = (lastLn?.items || []).filter(it => it.e === undefined && !it.m && it.t);
            const picked = [];
            for (let i = wordItems.length - 1; i >= 0; i--) {
                picked.unshift(wordItems[i].t);
                if (picked.length >= 2 && picked.join(' ').length >= 8) break;
                if (picked.length >= 3) break;
            }
            let surahId = wordItems.length > 0 ? wordItems[wordItems.length - 1].s : null;
            if (picked.length === 0) {
                const prevAyahs = quranData.pages[p - 2]?.ayahs || [];
                const lastAyah = prevAyahs.length > 0 ? prevAyahs[prevAyahs.length - 1] : null;
                if (lastAyah?.t) {
                    const toks = String(lastAyah.t).trim().split(/\s+/).filter(Boolean);
                    picked.push(...toks.slice(-2));
                    surahId = lastAyah.s;
                }
            }
            const surahMeta = surahId ? quranData.surahs.find(s => s.id === surahId) : null;
            if (picked.length > 0) {
                prevPagePreview = {
                    page: p - 1,
                    wordsText: picked.join(' '),
                    surahName: surahMeta ? surahMeta.name : null,
                };
            }
        }

        let nextPagePreview = null;
        if (p < 604) {
            const nextPageObj = quranPageLines?.pages?.[p] || null;
            const firstLn = nextPageObj?.lines?.[0] || null;
            const wordItems = (firstLn?.items || []).filter(it => it.e === undefined && !it.m && it.t);
            const picked = [];
            for (const it of wordItems) {
                picked.push(it.t);
                if (picked.length >= 2 && picked.join(' ').length >= 8) break;
                if (picked.length >= 3) break;
            }
            if (picked.length === 0 && quranData.pages[p]?.ayahs?.[0]?.t) {
                const toks = String(quranData.pages[p].ayahs[0].t).trim().split(/\s+/).filter(Boolean);
                picked.push(...toks.slice(0, 2));
            }
            const startSurah = (nextPageObj?.surahStarts || []).find(st => firstLn && st.beforeLine === firstLn.l);
            const surahMeta = startSurah ? quranData.surahs.find(s => s.id === startSurah.s) : null;
            if (picked.length > 0) {
                nextPagePreview = {
                    page: p + 1,
                    wordsText: picked.join(' '),
                    surahName: surahMeta ? surahMeta.name : null,
                };
            }
        }

        const getVerseUthmaniWords = (surahId, ayahNum) => {
            const start = wordIndex.ayahStartIdx.get(`${surahId}:${ayahNum}`);
            if (start == null) return [];
            const out = [];
            for (let k = start; k < wordIndex.words.length; k++) {
                const w = wordIndex.words[k];
                if (w.surah !== surahId || w.ayah !== ayahNum) break;
                if (w.uthmani) out.push(w.uthmani);
            }
            return out;
        };

        let prevPagePreview620 = prevPagePreview;
        if (p > 1 && MUSHAF_620_PAGE_STARTS[p - 1]) {
            const [curS, curA] = MUSHAF_620_PAGE_STARTS[p - 1];
            let prevS = curS;
            let prevA = curA - 1;
            if (prevA < 1) {
                prevS = Math.max(1, curS - 1);
                prevA = QURAN_AYAH_CHAR_LENGTHS[prevS - 1]?.length || 1;
            }
            const toks = getVerseUthmaniWords(prevS, prevA);
            const picked = [];
            for (let i = toks.length - 1; i >= 0; i--) {
                picked.unshift(toks[i]);
                if (picked.length >= 2 && picked.join(' ').length >= 8) break;
                if (picked.length >= 3) break;
            }
            const surahMeta = quranData.surahs.find(s => s.id === prevS) || null;
            if (picked.length > 0) {
                prevPagePreview620 = {
                    page: p - 1,
                    wordsText: picked.join(' '),
                    surahName: surahMeta ? surahMeta.name : null,
                };
            }
        }

        let nextPagePreview620 = nextPagePreview;
        if (p < 604 && MUSHAF_620_PAGE_STARTS[p]) {
            const [nextS, nextA] = MUSHAF_620_PAGE_STARTS[p];
            const toks = getVerseUthmaniWords(nextS, nextA);
            const picked = [];
            for (const t of toks) {
                picked.push(t);
                if (picked.length >= 2 && picked.join(' ').length >= 8) break;
                if (picked.length >= 3) break;
            }
            const surahMeta = nextA === 1 ? (quranData.surahs.find(s => s.id === nextS) || null) : null;
            if (picked.length > 0) {
                nextPagePreview620 = {
                    page: p + 1,
                    wordsText: picked.join(' '),
                    surahName: surahMeta ? surahMeta.name : null,
                };
            }
        }

        return {
            page: p,
            surahs: quranData.surahs,
            ayahs: ayahsWithWords,
            mushafLines,
            surahStarts: pageLinesObj?.surahStarts || [],
            prevPagePreview,
            nextPagePreview,
            prevPagePreview620,
            nextPagePreview620,
        };
    };

    const setManualSurah = async (surah) => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        session.setManualSurah(surah);
        lastProgressAtMs = Date.now();
        emitState();
        return getSnapshotState();
    };

    const setManualPage = async (page) => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        session.setManualPage(page);
        lastProgressAtMs = Date.now();
        emitState();
        return getSnapshotState();
    };

    const jumpToWord = async (flatIdx) => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        session.jumpToWordIdx(flatIdx, true, true);
        lastProgressAtMs = Date.now();
        emitState();
        return getSnapshotState();
    };

    const setAutoDetect = async () => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        clearAudioRing();
        lastHeardText = '';
        session.setAutoDetectMode();
        lastProgressAtMs = Date.now();
        appendDebugLog('auto-detect-reset', {});
        emitState();
        return getSnapshotState();
    };

    const searchLocalWindow = async (centerPage) => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        const res = session.primeLocalWindow(centerPage, {
            strict: true,
            lockToPageStart: false,
            recentTranscript: lastHeardText,
        });
        lastProgressAtMs = Date.now();
        appendDebugLog('search-local-window', {
            centerPage,
            immediateMatch: Boolean(res?.immediateLocalMatch),
        });
        emitState();
        return getSnapshotState();
    };

    const primeBookmarkPage = async (page) => {
        await ensureDataAndEngine();
        if (!session) session = createSession();
        session.primeLocalWindow(page, {
            strict: false,
            lockToPageStart: true,
        });
        lastProgressAtMs = Date.now();
        appendDebugLog('prime-bookmark-page', { page });
        emitState();
        return getSnapshotState();
    };

    const resolveLineOnPage = (pageNum, surahId, ayahNum, wordOrd) => {
        const pgLines = quranPageLines?.pages?.[pageNum - 1]?.lines || [];
        let fallbackLine = null;
        for (const ln of pgLines) {
            for (const it of (ln.items || [])) {
                if (it.e !== undefined || it.m) continue;
                if (it.s === surahId && it.a === ayahNum) {
                    if (fallbackLine === null) fallbackLine = ln.l;
                    if (Number(it.w) === Number(wordOrd)) return ln.l;
                }
            }
        }
        return fallbackLine;
    };

    const searchQuran = async (rawQuery, { maxResults = 80 } = {}) => {
        await ensureDataAndEngine();
        const raw = String(rawQuery || '').trim();
        if (!raw) return { ok: true, query: '', results: [] };

        const toAsciiDigits = (s) => s.replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
        const ascii = toAsciiDigits(raw).trim();
        const surahNames = new Map((quranData?.surahs || []).map(s => [s.id, s.name]));
        const words = wordIndex.words;

        const buildHit = (idx, matchLen, rank = 1) => {
            const w = words[idx];
            if (!w) return null;
            const winStart = Math.max(0, idx - 2);
            const winEnd = Math.min(words.length, idx + matchLen + 4);
            const snippetTokens = [];
            for (let k = winStart; k < winEnd; k++) {
                snippetTokens.push({
                    text: words[k].uthmani,
                    isMatch: k >= idx && k < idx + matchLen,
                });
            }
            return {
                flatIdx: w.idx,
                page: w.page,
                surah: w.surah,
                surahName: surahNames.get(w.surah) || '',
                ayah: w.ayah,
                line: resolveLineOnPage(w.page, w.surah, w.ayah, w.wordIdx),
                snippetTokens,
                snippetText: snippetTokens.map(t => t.text).join(' '),
                rank,
            };
        };

        // 1. Direct page number lookup (1..604)
        if (/^\d{1,3}$/.test(ascii)) {
            const pNum = Math.trunc(Number(ascii));
            if (pNum >= 1 && pNum <= 604) {
                const startIdx = wordIndex.pageStartIdx.get(pNum) ?? 0;
                const hit = buildHit(startIdx, 1, 0);
                return { ok: true, query: raw, results: hit ? [hit] : [] };
            }
        }

        // 2. Direct surah:ayah reference lookup (e.g. "2:255")
        const saMatch = /^(\d{1,3})\s*[:：]\s*(\d{1,3})$/.exec(ascii);
        if (saMatch) {
            const sId = Number(saMatch[1]);
            const aId = Number(saMatch[2]);
            const idx = wordIndex.ayahStartIdx.get(`${sId}:${aId}`);
            if (idx != null) {
                const hit = buildHit(idx, 1, 0);
                return { ok: true, query: raw, results: hit ? [hit] : [] };
            }
        }

        const qTokens = ascii
            .split(/\s+/)
            .map(tok => trackerEngineMod.normalizeArabicToken(tok))
            .filter(Boolean);
        if (qTokens.length === 0) return { ok: true, query: raw, results: [] };

        const qSkels = qTokens.map(t => trackerEngineMod.toPhoneticSkeleton(t));
        const hits = [];
        const maxScan = Math.max(maxResults * 3, 180);

        if (qTokens.length === 1) {
            const q0 = qTokens[0];
            const s0 = qSkels[0];
            for (let i = 0; i < words.length; i++) {
                const w = words[i];
                let rank = 0;
                if (w.norm === q0 || (s0 && w.skel === s0)) {
                    rank = 1;
                } else if (q0.length >= 2 && (w.norm.startsWith(q0) || w.norm.includes(q0))) {
                    rank = 2;
                }
                if (rank > 0) {
                    hits.push(buildHit(i, 1, rank));
                    if (hits.length >= maxScan) break;
                }
            }
        } else {
            const nToks = qTokens.length;
            const limit = words.length - nToks;
            for (let i = 0; i <= limit; i++) {
                let exactCount = 0;
                let ok = true;
                for (let k = 0; k < nToks; k++) {
                    const w = words[i + k];
                    const qt = qTokens[k];
                    const qs = qSkels[k];
                    if (w.norm === qt) {
                        exactCount++;
                    } else if (qs && w.skel === qs) {
                        exactCount += 0.85;
                    } else if (k === nToks - 1 && qt.length >= 2 && w.norm.startsWith(qt)) {
                        exactCount += 0.6;
                    } else {
                        ok = false;
                        break;
                    }
                }
                if (ok) {
                    const rank = exactCount >= nToks - 0.2 ? 1 : 2;
                    hits.push(buildHit(i, nToks, rank));
                    i += Math.max(0, nToks - 1);
                    if (hits.length >= maxScan) break;
                }
            }
        }

        hits.sort((a, b) => (a.rank - b.rank) || (a.flatIdx - b.flatIdx));
        return {
            ok: true,
            query: raw,
            results: hits.slice(0, maxResults),
        };
    };

    const dismissMistake = (mistakeId) => {
        if (!session) return false;
        const ok = session.dismissMistake(mistakeId);
        if (ok) emitState();
        return ok;
    };

    return {
        start,
        stop,
        pushAudioChunk,
        updateStudent,
        isActive: () => active,
        getSnapshotState,
        getSurahs,
        getPage,
        setManualSurah,
        setManualPage,
        jumpToWord,
        setAutoDetect,
        searchLocalWindow,
        primeBookmarkPage,
        searchQuran,
        dismissMistake,
    };
}

module.exports = {
    createTrackerController,
    syncWordIndexPagesWithMushafLines,
};
