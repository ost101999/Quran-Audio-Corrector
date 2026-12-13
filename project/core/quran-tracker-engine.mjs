const MUQATTAAT_MAP = {
    'الم': ['الف', 'لام', 'ميم'],
    'المص': ['الف', 'لام', 'ميم', 'صاد'],
    'الر': ['الف', 'لام', 'را'],
    'المر': ['الف', 'لام', 'ميم', 'را'],
    'كهيعص': ['كاف', 'ها', 'يا', 'عين', 'صاد'],
    'طه': ['طا', 'ها'],
    'طسم': ['طا', 'سين', 'ميم'],
    'طس': ['طا', 'سين'],
    'يس': ['يا', 'سين'],
    'ص': ['صاد'],
    'حم': ['حا', 'ميم'],
    'عسق': ['عين', 'سين', 'قاف'],
    'ق': ['قاف'],
    'ن': ['نون'],
};

const UTHMANI_TA_MARBUTA_WORDS = new Map([
    ['رحمت', 'رحمه'],
    ['ورحمت', 'ورحمه'],
    ['نعمت', 'نعمه'],
    ['ونعمت', 'ونعمه'],
    ['بنعمت', 'بنعمه'],
    ['امرات', 'امراه'],
    ['سنت', 'سنه'],
    ['شجرت', 'شجره'],
    ['قرت', 'قره'],
    ['جنت', 'جنه'],
    ['لعنت', 'لعنه'],
    ['ولعنت', 'ولعنه'],
    ['معصيت', 'معصيه'],
    ['بقيت', 'بقيه'],
    ['فطرت', 'فطره'],
    ['ابنت', 'ابنه'],
    ['كلمت', 'كلمه'],
    ['وكلمت', 'وكلمه'],
    ['مرضات', 'مرضاه'],
    ['ذات', 'ذات'],
]);

const COMPOUND_SPLIT_RULES = [
    [/^يايها$/, ['يا', 'ايها']],
    [/^ياايها$/, ['يا', 'ايها']],
    [/^هاولاء$/, ['ها', 'اولاء']],
    [/^هاؤلاء$/, ['ها', 'اولاء']],
    [/^يابني$/, ['يا', 'بني']],
    [/^يابني$/, ['يا', 'بني']],
    [/^يابتي$/, ['يا', 'ابت']],
    [/^ياابت$/, ['يا', 'ابت']],
    [/^ياليتني$/, ['يا', 'ليتني']],
    [/^يامريم$/, ['يا', 'مريم']],
    [/^ياموسي$/, ['يا', 'موسي']],
    [/^يانوح$/, ['يا', 'نوح']],
    [/^ياابراهيم$/, ['يا', 'ابراهيم']],
    [/^ياصالح$/, ['يا', 'صالح']],
    [/^ياهود$/, ['يا', 'هود']],
    [/^ياقوم$/, ['يا', 'قوم']],
    [/^ويكان$/, ['وي', 'كان']],
    [/^ويكانه$/, ['وي', 'كانه']],
    [/^الا$/, ['ان', 'لا']],
    [/^والا$/, ['و', 'ان', 'لا']],
    [/^كيلا$/, ['كي', 'لا']],
    [/^لكيلا$/, ['لكي', 'لا']],
];

export function normalizeArabicToken(raw) {
    let w = String(raw || '').trim();
    if (!w) return '';

    // Remove Quranic pause/ornament signs, zero-width characters, punctuation, and tatweel
    w = w.replace(/[\u200B-\u200F\u061C\uFEFF\u0640\u06D6-\u06ED۞۩﴿﴾«»،؛؟.,!?\d٠-٩]/g, '');

    // Remove harakat EXCEPT dagger alef (\u0670) so we can map Uthmani orthographic forms accurately
    w = w.replace(/[\u0610-\u061A\u064B-\u065F]/g, '');

    // Convert Uthmani waw+dagger-alef (صلوٰة, زكوٰة, حيوٰة, ربا) and standalone dagger-alef (\u0670)
    w = w.replace(/و\u0670/g, 'ا');
    w = w.replace(/[ىي]\u0670/g, 'ي');
    w = w.replace(/\u0670/g, 'ا');

    // Normalize hamza / alef / ta-marbuta forms
    w = w.replace(/[أإآٱ]/g, 'ا');
    w = w.replace(/ة/g, 'ه');
    w = w.replace(/ى/g, 'ي');
    w = w.replace(/ؤ/g, 'و');
    w = w.replace(/ئ/g, 'ي');
    w = w.replace(/ء/g, '');

    // Remove non-Arabic artifacts
    w = w.replace(/[^\u0621-\u064A]/g, '');
    if (!w) return '';

    if (UTHMANI_TA_MARBUTA_WORDS.has(w)) {
        w = UTHMANI_TA_MARBUTA_WORDS.get(w);
    }
    return w;
}

export function toPhoneticSkeleton(normWord) {
    if (!normWord) return '';
    if (normWord.length <= 2) return normWord;
    // Preserve first character (to catch يعملون vs تعملون / وما vs فما) and drop medial alef quirks
    const head = normWord[0];
    const tail = normWord.slice(1).replace(/ا/g, '');
    return head + (tail || normWord.slice(1));
}

export function expandSpokenTokens(rawText) {
    const rawWords = String(rawText || '').trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (const raw of rawWords) {
        const norm = normalizeArabicToken(raw);
        if (!norm) continue;

        let handled = false;
        for (const [re, parts] of COMPOUND_SPLIT_RULES) {
            if (re.test(norm)) {
                out.push(...parts);
                handled = true;
                break;
            }
        }
        if (handled) continue;

        if (MUQATTAAT_MAP[norm]) {
            out.push(...MUQATTAAT_MAP[norm]);
            continue;
        }
        out.push(norm);
    }
    return out;
}

function getUthmaniVariants(rawWord) {
    const norm = normalizeArabicToken(rawWord);
    if (!norm) return { norm: '', skel: '', splitNorms: null };

    if (MUQATTAAT_MAP[norm]) {
        return {
            norm,
            skel: toPhoneticSkeleton(norm),
            splitNorms: MUQATTAAT_MAP[norm],
        };
    }

    for (const [re, parts] of COMPOUND_SPLIT_RULES) {
        if (re.test(norm)) {
            return {
                norm,
                skel: toPhoneticSkeleton(norm),
                splitNorms: parts,
            };
        }
    }

    return {
        norm,
        skel: toPhoneticSkeleton(norm),
        splitNorms: null,
    };
}

function boundedEditDistance(a, b, maxDist = 2) {
    if (a === b) return 0;
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > maxDist) return maxDist + 1;

    let prev = new Array(lb + 1);
    let curr = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;

    for (let i = 1; i <= la; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        for (let j = 1; j <= lb; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            curr[j] = val;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }
    return prev[lb];
}

export function tokensMatch(spokenNorm, targetEntry) {
    if (!spokenNorm || !targetEntry) return 0;
    if (spokenNorm === targetEntry.norm) return 1.0;

    const spokenSkel = toPhoneticSkeleton(spokenNorm);
    if (spokenSkel && spokenSkel === targetEntry.skel) return 0.96;

    // Careful fuzzy tolerance only for >= 5 char words that share both first and last letters
    // so prefix/suffix memorization errors (تعملون/يعملون, لهم/لكم, وما/فما) are NEVER masked
    if (
        spokenNorm.length >= 5 &&
        targetEntry.norm.length >= 5 &&
        spokenNorm[0] === targetEntry.norm[0] &&
        spokenNorm[spokenNorm.length - 1] === targetEntry.norm[targetEntry.norm.length - 1]
    ) {
        if (boundedEditDistance(spokenSkel, targetEntry.skel, 1) <= 1) {
            return 0.85;
        }
    }
    return 0;
}

export function buildQuranWordIndex(quranPagesData) {
    const words = [];
    const ayahStartIdx = new Map();
    const pageStartIdx = new Map();
    const surahStartIdx = new Map();
    const bigramMap = new Map();

    const pages = Array.isArray(quranPagesData?.pages) ? quranPagesData.pages : [];
    for (const pObj of pages) {
        const pageNum = pObj.page;
        for (const aObj of (pObj.ayahs || [])) {
            const surah = aObj.s;
            const ayah = aObj.a;
            const rawTokens = String(aObj.t || '').trim().split(/\s+/).filter(Boolean);
            const totalWords = rawTokens.length;

            for (let wIdx = 0; wIdx < totalWords; wIdx++) {
                const uthmani = rawTokens[wIdx];
                const { norm, skel, splitNorms } = getUthmaniVariants(uthmani);
                if (!norm) continue;

                const flatIdx = words.length;
                if (!pageStartIdx.has(pageNum)) pageStartIdx.set(pageNum, flatIdx);
                if (!surahStartIdx.has(surah)) surahStartIdx.set(surah, flatIdx);
                const ayahKey = `${surah}:${ayah}`;
                if (!ayahStartIdx.has(ayahKey)) ayahStartIdx.set(ayahKey, flatIdx);

                words.push({
                    idx: flatIdx,
                    page: pageNum,
                    surah,
                    ayah,
                    wordIdx: wIdx,
                    totalWordsInAyah: totalWords,
                    uthmani,
                    norm,
                    skel,
                    splitNorms,
                });

                if (flatIdx > 0) {
                    const prev = words[flatIdx - 1];
                    const bgSkel = `${prev.skel} ${skel}`;
                    if (!bigramMap.has(bgSkel)) bigramMap.set(bgSkel, []);
                    bigramMap.get(bgSkel).push(flatIdx - 1);
                }
            }
        }
    }

    return {
        surahs: Array.isArray(quranPagesData?.surahs) ? quranPagesData.surahs : [],
        pages,
        words,
        ayahStartIdx,
        pageStartIdx,
        surahStartIdx,
        bigramMap,
    };
}

function stripNonVersePreamble(spokenTokens) {
    if (!Array.isArray(spokenTokens) || spokenTokens.length === 0) return [];
    let start = 0;
    // Skip Isti'adhah if spoken at start
    if (
        spokenTokens.length >= 5 &&
        spokenTokens[0] === 'اعوذ' &&
        spokenTokens[1] === 'بالله'
    ) {
        start = Math.min(spokenTokens.length, 5);
    }
    const rest = spokenTokens.slice(start);
    // Strip Basmalah only if there are MORE words after it (Surah transition),
    // otherwise keep it so Surah 1:1 still matches!
    if (
        rest.length > 4 &&
        rest[0] === 'بسم' &&
        rest[1] === 'الله' &&
        toPhoneticSkeleton(rest[2]) === 'ارحمن' &&
        rest[3] === 'الرحيم'
    ) {
        return rest.slice(4);
    }
    return rest;
}

function alignWindow(spokenTokens, targetWords) {
    const m = spokenTokens.length;
    const n = targetWords.length;
    if (m === 0 || n === 0) return { score: -Infinity, pairs: [] };

    // Semi-global alignment: free start/end skips in targetWords, penalize gaps/mismatches
    const dp = Array.from({ length: m + 1 }, () => new Float64Array(n + 1));
    const back = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1)); // 1=diag, 2=up(spoken extra), 3=left(target skip)

    for (let i = 1; i <= m; i++) {
        dp[i][0] = i * -1.7;
        back[i][0] = 2;
    }
    for (let j = 0; j <= n; j++) {
        dp[0][j] = 0; // free start position in target window
    }

    for (let i = 1; i <= m; i++) {
        const sp = spokenTokens[i - 1];
        for (let j = 1; j <= n; j++) {
            const sim = tokensMatch(sp, targetWords[j - 1]);
            const diagScore = dp[i - 1][j - 1] + (sim > 0 ? sim * 2.4 : -1.4);
            const upScore = dp[i - 1][j] - 1.7; // extra spoken word
            const leftScore = dp[i][j - 1] - 0.75; // skipped target word

            if (diagScore >= upScore && diagScore >= leftScore) {
                dp[i][j] = diagScore;
                back[i][j] = 1;
            } else if (upScore >= leftScore) {
                dp[i][j] = upScore;
                back[i][j] = 2;
            } else {
                dp[i][j] = leftScore;
                back[i][j] = 3;
            }
        }
    }

    let bestJ = 0;
    let bestScore = -Infinity;
    for (let j = 1; j <= n; j++) {
        if (dp[m][j] > bestScore) {
            bestScore = dp[m][j];
            bestJ = j;
        }
    }

    const ops = [];
    let i = m;
    let j = bestJ;
    while (i > 0 || j > 0) {
        if (i === 0) break; // free start
        const b = back[i][j];
        if (b === 1) {
            const sim = tokensMatch(spokenTokens[i - 1], targetWords[j - 1]);
            ops.push({ type: sim > 0 ? 'match' : 'sub', spokenIdx: i - 1, targetIdx: j - 1, sim });
            i--;
            j--;
        } else if (b === 2) {
            ops.push({ type: 'ins', spokenIdx: i - 1, targetIdx: j });
            i--;
        } else {
            ops.push({ type: 'del', spokenIdx: i, targetIdx: j - 1 });
            j--;
        }
    }
    ops.reverse();
    return { score: bestScore, ops, startTargetOffset: j, endTargetOffset: bestJ - 1 };
}

export class QuranTrackerSession {
    constructor(wordIndex, opts = {}) {
        this.index = wordIndex;
        this.locked = false;
        this.cursorIdx = 0;
        this.hintPage = Number.isInteger(opts.hintPage) ? opts.hintPage : null;
        this.hintSurah = Number.isInteger(opts.hintSurah) ? opts.hintSurah : null;
        this.mistakes = [];
        this.pendingMismatch = null;
        this.lastMistakeKeyAt = new Map();
        this.lastMatchedPromptWords = [];

        if (Number.isInteger(opts.startSurah) && this.index.surahStartIdx.has(opts.startSurah)) {
            this.jumpToWordIdx(this.index.surahStartIdx.get(opts.startSurah), true);
        } else if (Number.isInteger(opts.startPage) && this.index.pageStartIdx.has(opts.startPage)) {
            this.jumpToWordIdx(this.index.pageStartIdx.get(opts.startPage), true);
        }
    }

    jumpToWordIdx(flatIdx, lockNow = true) {
        const words = this.index.words;
        if (words.length === 0) return null;
        const clamped = Math.max(0, Math.min(words.length - 1, flatIdx));
        this.cursorIdx = clamped;
        this.locked = lockNow;
        this.pendingMismatch = null;
        return this.getPositionState();
    }

    setManualSurah(surah) {
        const idx = this.index.surahStartIdx.get(Number(surah));
        if (idx == null) return null;
        return this.jumpToWordIdx(idx, true);
    }

    setManualPage(page) {
        const idx = this.index.pageStartIdx.get(Number(page));
        if (idx == null) return null;
        return this.jumpToWordIdx(idx, true);
    }

    setAutoDetectMode() {
        this.locked = false;
        this.pendingMismatch = null;
        return this.getPositionState();
    }

    dismissMistake(mistakeId) {
        const m = this.mistakes.find(x => x.id === mistakeId);
        if (!m) return false;
        m.dismissed = true;
        return true;
    }

    getActiveMistakes() {
        return this.mistakes.filter(m => !m.dismissed);
    }

    getPromptContext() {
        if (!this.locked || this.index.words.length === 0) return '';
        const start = Math.max(0, this.cursorIdx - 8);
        const slice = this.index.words.slice(start, this.cursorIdx + 1).map(w => w.uthmani);
        return slice.join(' ');
    }

    getPositionState() {
        const w = this.index.words[this.cursorIdx] || null;
        return {
            locked: this.locked,
            cursorIdx: this.cursorIdx,
            page: w ? w.page : 1,
            surah: w ? w.surah : 1,
            ayah: w ? w.ayah : 1,
            wordIdx: w ? w.wordIdx : 0,
            totalWordsInAyah: w ? w.totalWordsInAyah : 1,
            uthmaniWord: w ? w.uthmani : '',
            mistakes: this.getActiveMistakes(),
        };
    }

    _recordMistake({ type, targetWord, heardText, nowMs }) {
        if (!targetWord) return null;
        const key = `${targetWord.surah}:${targetWord.ayah}:${targetWord.wordIdx}:${type}`;
        const prevAt = this.lastMistakeKeyAt.get(key);
        if (prevAt !== undefined && nowMs - prevAt < 9000) return null;

        this.lastMistakeKeyAt.set(key, nowMs);
        const entry = {
            id: `err_${nowMs}_${this.mistakes.length + 1}`,
            type,
            surah: targetWord.surah,
            ayah: targetWord.ayah,
            wordIdx: targetWord.wordIdx,
            totalWordsInAyah: targetWord.totalWordsInAyah,
            page: targetWord.page,
            flatIdx: targetWord.idx,
            expectedWord: targetWord.uthmani,
            heardText: String(heardText || '').trim(),
            timestampMs: nowMs,
            dismissed: false,
        };
        this.mistakes.push(entry);
        return entry;
    }

    _autoLocate(spokenTokens) {
        if (spokenTokens.length < 3) return null;
        const candidates = new Set();
        for (let i = 0; i < spokenTokens.length - 1; i++) {
            const bg = `${toPhoneticSkeleton(spokenTokens[i])} ${toPhoneticSkeleton(spokenTokens[i + 1])}`;
            const hits = this.index.bigramMap.get(bg);
            if (!hits) continue;
            for (const h of hits) {
                if (candidates.size >= 120) break;
                candidates.add(h);
            }
        }

        if (candidates.size === 0) return null;
        const words = this.index.words;
        let best = null;

        for (const candStart of candidates) {
            const lo = Math.max(0, candStart - 3);
            const hi = Math.min(words.length, candStart + spokenTokens.length + 8);
            const slice = words.slice(lo, hi);
            const aln = alignWindow(spokenTokens, slice);
            const matchedCount = aln.ops.filter(o => o.type === 'match').length;
            if (matchedCount < 3) continue;

            const ratio = matchedCount / spokenTokens.length;
            if (ratio < 0.6) continue;

            let bonus = 0;
            const endWord = slice[Math.max(0, aln.endTargetOffset)];
            if (this.hintPage && endWord && Math.abs(endWord.page - this.hintPage) <= 2) bonus += 1.5;
            if (this.hintSurah && endWord && endWord.surah === this.hintSurah) bonus += 1.2;

            const totalScore = aln.score + bonus;
            if (!best || totalScore > best.totalScore) {
                best = {
                    totalScore,
                    matchedCount,
                    endFlatIdx: lo + Math.max(0, aln.endTargetOffset),
                };
            }
        }

        return best;
    }

    processTranscript(rawTranscript, nowMs = Date.now()) {
        const expanded = expandSpokenTokens(rawTranscript);
        const spokenTokens = stripNonVersePreamble(expanded);
        if (spokenTokens.length === 0) {
            return { state: this.getPositionState(), newMistake: null, matched: false };
        }

        if (!this.locked) {
            // Check exact Surah 1:1 Basmalah if spoken alone
            if (
                spokenTokens.length >= 3 &&
                spokenTokens[0] === 'بسم' &&
                spokenTokens[1] === 'الله' &&
                toPhoneticSkeleton(spokenTokens[2]) === 'ارحمن'
            ) {
                // Only treat as Basmalah preview; wait for next verse to distinguish Surah 1 vs Surah 2..114
                if (spokenTokens.length >= 5 && spokenTokens[4] === 'الحمد') {
                    this.jumpToWordIdx(0, true);
                } else {
                    return { state: this.getPositionState(), newMistake: null, matched: false };
                }
            }

            const located = this._autoLocate(spokenTokens);
            if (!located) {
                return { state: this.getPositionState(), newMistake: null, matched: false };
            }
            this.cursorIdx = located.endFlatIdx;
            this.locked = true;
            this.pendingMismatch = null;
            return { state: this.getPositionState(), newMistake: null, matched: true, autoLocked: true };
        }

        const words = this.index.words;
        const winStart = Math.max(0, this.cursorIdx - 8);
        const winEnd = Math.min(words.length, this.cursorIdx + 44);
        const windowSlice = words.slice(winStart, winEnd);
        const aln = alignWindow(spokenTokens, windowSlice);

        const matchOps = aln.ops.filter(o => o.type === 'match');
        const matchRatio = matchOps.length / spokenTokens.length;

        // If student is matching words in the expected region
        if (matchOps.length >= 2 && matchRatio >= 0.55) {
            const firstMatchFlat = winStart + matchOps[0].targetIdx;
            const lastMatchFlat = winStart + matchOps[matchOps.length - 1].targetIdx;

            if (lastMatchFlat <= this.cursorIdx) {
                this.pendingMismatch = null;
                return { state: this.getPositionState(), newMistake: null, matched: true, repeated: true };
            }

            // Detect bounded mistakes INSIDE the matched span (e.g., skipped word(s) or substituted word between two anchors!)
            let newMistake = null;
            const firstOpIdx = aln.ops.findIndex(o => o.type === 'match');
            const lastOpIdx = aln.ops.length - 1 - [...aln.ops].reverse().findIndex(o => o.type === 'match');

            if (firstOpIdx >= 0 && lastOpIdx > firstOpIdx) {
                const interiorOps = aln.ops.slice(firstOpIdx, lastOpIdx + 1);
                const badOp = interiorOps.find(o => o.type === 'sub' || o.type === 'del');
                if (badOp) {
                    const targetWord = windowSlice[badOp.targetIdx];
                    const heardToken = badOp.type === 'sub' ? spokenTokens[badOp.spokenIdx] : '';
                    if (targetWord && targetWord.idx >= this.cursorIdx - 1) {
                        newMistake = this._recordMistake({
                            type: badOp.type === 'del' ? 'skipped' : 'wrong_word',
                            targetWord,
                            heardText: heardToken,
                            nowMs,
                        });
                    }
                }
            }

            // Also detect forward gap from cursorIdx + 1 (student jumped forward over 1..N words without speaking them)
            if (!newMistake && firstMatchFlat > this.cursorIdx + 1 && matchOps.length >= 3) {
                const skippedCount = firstMatchFlat - (this.cursorIdx + 1);
                if (skippedCount >= 1 && skippedCount <= 30) {
                    const missedWord = words[this.cursorIdx + 1];
                    newMistake = this._recordMistake({
                        type: 'skipped',
                        targetWord: missedWord,
                        heardText: spokenTokens.slice(0, 3).join(' '),
                        nowMs,
                    });
                }
            }

            if (lastMatchFlat > this.cursorIdx) {
                this.cursorIdx = lastMatchFlat;
            }

            // If there is a trailing mismatch right after the last matched word (e.g. wrong word at end of window),
            // hold it in pendingMismatch for 1 confirmation step so self-corrections don't cause false alerts.
            if (!newMistake && lastOpIdx >= 0 && lastOpIdx < aln.ops.length - 1) {
                const trailingBad = aln.ops.slice(lastOpIdx + 1).find(o => o.type === 'sub' || o.type === 'ins');
                const expectedNext = words[Math.min(words.length - 1, this.cursorIdx + 1)];
                if (trailingBad && expectedNext) {
                    const trailingHeard = spokenTokens[trailingBad.spokenIdx] || '';
                    if (
                        this.pendingMismatch &&
                        this.pendingMismatch.expectedIdx === expectedNext.idx &&
                        this.pendingMismatch.key === trailingHeard &&
                        nowMs - this.pendingMismatch.atMs < 4500
                    ) {
                        newMistake = this._recordMistake({
                            type: 'wrong_word',
                            targetWord: expectedNext,
                            heardText: trailingHeard,
                            nowMs,
                        });
                        this.pendingMismatch = null;
                    } else {
                        this.pendingMismatch = {
                            atMs: nowMs,
                            key: trailingHeard,
                            expectedIdx: expectedNext.idx,
                        };
                    }
                    return { state: this.getPositionState(), newMistake, matched: true };
                }
            }

            this.pendingMismatch = null;
            return { state: this.getPositionState(), newMistake, matched: true };
        }

        // Handle weak/mismatching transcripts with a 2-step confirmation grace window
        // so single clipped segments or immediate self-corrections don't cause false alarms
        if (spokenTokens.length >= 3 && matchRatio < 0.55) {
            const expectedNext = words[Math.min(words.length - 1, this.cursorIdx + 1)];
            const snippetKey = spokenTokens.slice(0, 3).join(' ');

            // Check if student wandered into another Surah/Ayah completely (Mutashabihat)
            const remote = this._autoLocate(spokenTokens);
            if (remote && Math.abs(remote.endFlatIdx - this.cursorIdx) > 45 && remote.matchedCount >= 4) {
                if (this.pendingMismatch && nowMs - this.pendingMismatch.atMs < 4500) {
                    const mistake = this._recordMistake({
                        type: 'mutashabihat_jump',
                        targetWord: expectedNext,
                        heardText: spokenTokens.join(' '),
                        nowMs,
                    });
                    this.pendingMismatch = null;
                    return { state: this.getPositionState(), newMistake: mistake, matched: false };
                }
                this.pendingMismatch = { atMs: nowMs, key: snippetKey, expectedIdx: expectedNext?.idx };
                return { state: this.getPositionState(), newMistake: null, matched: false, pending: true };
            }

            if (
                this.pendingMismatch &&
                nowMs - this.pendingMismatch.atMs < 4500 &&
                this.pendingMismatch.expectedIdx === expectedNext?.idx
            ) {
                const mistake = this._recordMistake({
                    type: 'wrong_word',
                    targetWord: expectedNext,
                    heardText: spokenTokens.slice(0, 4).join(' '),
                    nowMs,
                });
                this.pendingMismatch = null;
                return { state: this.getPositionState(), newMistake: mistake, matched: false };
            }

            this.pendingMismatch = { atMs: nowMs, key: snippetKey, expectedIdx: expectedNext?.idx };
            return { state: this.getPositionState(), newMistake: null, matched: false, pending: true };
        }

        return { state: this.getPositionState(), newMistake: null, matched: false };
    }
}
