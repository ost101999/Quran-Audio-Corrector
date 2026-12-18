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
    [/^كيلا$/, ['كي', 'لا']],
    [/^لكيلا$/, ['لكي', 'لا']],
];

const SPOKEN_BIGRAM_MERGES = new Map([
    ['يا ايها', 'يايها'],
    ['ها اولاء', 'هاولاء'],
    ['ها اولا', 'هاولاء'],
    ['يا بني', 'يابني'],
    ['يا ابت', 'يابتي'],
    ['يا ليتني', 'ياليتني'],
    ['كي لا', 'كيلا'],
    ['لكي لا', 'لكيلا'],
]);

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
    const normed = [];
    for (const raw of rawWords) {
        const norm = normalizeArabicToken(raw);
        if (!norm) continue;
        if (MUQATTAAT_MAP[norm]) {
            normed.push(...MUQATTAAT_MAP[norm]);
            continue;
        }
        normed.push(norm);
    }

    const out = [];
    for (let i = 0; i < normed.length; i++) {
        if (i + 1 < normed.length) {
            const pair = `${normed[i]} ${normed[i + 1]}`;
            const merged = SPOKEN_BIGRAM_MERGES.get(pair);
            if (merged) {
                out.push(merged);
                i++;
                continue;
            }
        }
        let handled = false;
        for (const [re, parts] of COMPOUND_SPLIT_RULES) {
            if (re.test(normed[i])) {
                // Keep Uthmani single-token form so يايها matches يايها directly
                if (parts[0] === 'يا' || parts[0] === 'ها' || parts[0] === 'كي' || parts[0] === 'لكي') {
                    out.push(normed[i] === 'ياايها' ? 'يايها' : (normed[i] === 'هاؤلاء' ? 'هاولاء' : normed[i]));
                } else {
                    out.push(...parts);
                }
                handled = true;
                break;
            }
        }
        if (!handled) out.push(normed[i]);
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

function softenArabicLetters(str) {
    return String(str || '')
        .replace(/[اوي]/g, '')
        .replace(/ق/g, 'ك')
        .replace(/[صث]/g, 'س')
        .replace(/[ضظذز]/g, 'ز')
        .replace(/ط/g, 'ت')
        .replace(/[عغ]/g, 'ا')
        .replace(/ح/g, 'ه');
}

export function toStreamPhonetic(normWord) {
    if (!normWord) return '';
    return softenArabicLetters(normWord) || normWord;
}

export function toSoftPhonetic(normWord) {
    if (!normWord) return '';
    let s = String(normWord);
    if (s.length >= 4 && (s[0] === 'و' || s[0] === 'ف' || s[0] === 'ب' || s[0] === 'ل')) {
        s = s.slice(1);
    }
    if (s.length >= 4 && s.startsWith('ال')) {
        s = s.slice(2);
    }
    return softenArabicLetters(s) || toStreamPhonetic(normWord) || toPhoneticSkeleton(normWord);
}

export function tokensMatch(spokenNorm, targetEntry, allowSoft = false) {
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

    if (allowSoft && targetEntry.soft) {
        const spSoft = toSoftPhonetic(spokenNorm);
        if (spSoft && spSoft === targetEntry.soft) return 0.78;
        if (
            spSoft.length >= 3 &&
            targetEntry.soft.length >= 3 &&
            Math.abs(spSoft.length - targetEntry.soft.length) <= 1 &&
            (spSoft[0] === targetEntry.soft[0] || spSoft[spSoft.length - 1] === targetEntry.soft[targetEntry.soft.length - 1])
        ) {
            if (boundedEditDistance(spSoft, targetEntry.soft, 1) <= 1) {
                return 0.70;
            }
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
    const unigramMap = new Map();
    const softBigramMap = new Map();
    const softUnigramMap = new Map();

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
                const soft = toSoftPhonetic(norm);
                const stream = toStreamPhonetic(norm);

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
                    soft,
                    stream,
                    splitNorms,
                });

                if (skel) {
                    if (!unigramMap.has(skel)) unigramMap.set(skel, []);
                    unigramMap.get(skel).push(flatIdx);
                }
                if (soft && soft.length >= 2) {
                    if (!softUnigramMap.has(soft)) softUnigramMap.set(soft, []);
                    softUnigramMap.get(soft).push(flatIdx);
                }

                if (flatIdx > 0) {
                    const prev = words[flatIdx - 1];
                    const bgSkel = `${prev.skel} ${skel}`;
                    if (!bigramMap.has(bgSkel)) bigramMap.set(bgSkel, []);
                    bigramMap.get(bgSkel).push(flatIdx - 1);

                    if (prev.soft && soft) {
                        const bgSoft = `${prev.soft} ${soft}`;
                        if (!softBigramMap.has(bgSoft)) softBigramMap.set(bgSoft, []);
                        softBigramMap.get(bgSoft).push(flatIdx - 1);
                    }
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
        unigramMap,
        softBigramMap,
        softUnigramMap,
    };
}

function stripNonVersePreamble(spokenTokens) {
    if (!Array.isArray(spokenTokens) || spokenTokens.length === 0) return [];
    let tokens = spokenTokens.slice();

    // 1. Strip full or left-clipped Isti'adhah at the start (when followed by more recitation)
    if (tokens.length >= 5 && tokens[0] === 'اعوذ' && tokens[1] === 'بالله') {
        const end = Math.min(tokens.length, 5);
        tokens = tokens.slice(end);
    } else if (
        tokens.length >= 6 &&
        tokens[0] === 'بالله' &&
        tokens[1] === 'من' &&
        tokens[2] === 'الشيطان' &&
        tokens[3] === 'الرجيم'
    ) {
        tokens = tokens.slice(4);
    } else if (
        tokens.length >= 5 &&
        tokens[0] === 'من' &&
        tokens[1] === 'الشيطان' &&
        tokens[2] === 'الرجيم'
    ) {
        tokens = tokens.slice(3);
    }

    // 2. Strip full or left-clipped Basmalah at start when followed by actual Surah text
    // (preserve standalone 4-word Basmalah for Surah 1:1!)
    if (
        tokens.length > 4 &&
        tokens[0] === 'بسم' &&
        tokens[1] === 'الله' &&
        toPhoneticSkeleton(tokens[2]) === 'ارحمن' &&
        tokens[3] === 'الرحيم'
    ) {
        tokens = tokens.slice(4);
    } else if (
        tokens.length >= 5 &&
        tokens[0] === 'الله' &&
        toPhoneticSkeleton(tokens[1]) === 'ارحمن' &&
        tokens[2] === 'الرحيم'
    ) {
        tokens = tokens.slice(3);
    } else if (
        tokens.length >= 4 &&
        toPhoneticSkeleton(tokens[0]) === 'ارحمن' &&
        tokens[1] === 'الرحيم'
    ) {
        tokens = tokens.slice(2);
    }

    // 3. Strip Basmalah appearing mid-window between end of one Surah and start of the next
    // (skip stripping when preceded by 'وانه' as in Surah 27:30)
    if (tokens.length >= 6) {
        for (let idx = 1; idx <= tokens.length - 5; idx++) {
            if (
                tokens[idx] === 'بسم' &&
                tokens[idx + 1] === 'الله' &&
                toPhoneticSkeleton(tokens[idx + 2]) === 'ارحمن' &&
                tokens[idx + 3] === 'الرحيم' &&
                tokens[idx - 1] !== 'وانه'
            ) {
                tokens = tokens.slice(0, idx).concat(tokens.slice(idx + 4));
                break;
            }
        }
    }

    return tokens;
}

function getMaxContiguousRun(matchOps) {
    if (!Array.isArray(matchOps) || matchOps.length === 0) return 0;
    let best = 1;
    let cur = 1;
    for (let i = 1; i < matchOps.length; i++) {
        if (
            matchOps[i].targetIdx - matchOps[i - 1].targetIdx === 1 &&
            matchOps[i].spokenIdx - matchOps[i - 1].spokenIdx === 1
        ) {
            cur++;
            if (cur > best) best = cur;
        } else {
            cur = 1;
        }
    }
    return best;
}

function alignWindow(spokenTokens, targetWords, { allowSoft = false } = {}) {
    const m = spokenTokens.length;
    const n = targetWords.length;
    if (m === 0 || n === 0) return { score: -Infinity, ops: [] };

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
            const sim = tokensMatch(sp, targetWords[j - 1], allowSoft);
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
            const sim = tokensMatch(spokenTokens[i - 1], targetWords[j - 1], allowSoft);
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

function alignCharStream(spStream, tgtStream) {
    const m = spStream.length;
    const n = tgtStream.length;
    if (m === 0 || n === 0) return { score: -Infinity, endCharIdx: -1, matchedChars: 0 };

    let prev = new Float64Array(n + 1);
    let curr = new Float64Array(n + 1);
    let prevStart = new Int32Array(n + 1);
    let currStart = new Int32Array(n + 1);
    for (let j = 0; j <= n; j++) prevStart[j] = j;

    for (let i = 1; i <= m; i++) {
        curr[0] = i * -1.1;
        currStart[0] = 0;
        const chA = spStream[i - 1];
        for (let j = 1; j <= n; j++) {
            const diag = prev[j - 1] + (chA === tgtStream[j - 1] ? 1.0 : -0.9);
            const up = prev[j] - 1.1;
            const left = curr[j - 1] - 1.1;
            if (diag >= up && diag >= left) {
                curr[j] = diag;
                currStart[j] = prevStart[j - 1];
            } else if (up >= left) {
                curr[j] = up;
                currStart[j] = prevStart[j];
            } else {
                curr[j] = left;
                currStart[j] = currStart[j - 1];
            }
        }
        const tp = prev; prev = curr; curr = tp;
        const ts = prevStart; prevStart = currStart; currStart = ts;
    }

    let bestScore = -Infinity;
    let bestJ = -1;
    for (let j = 1; j <= n; j++) {
        if (prev[j] > bestScore) {
            bestScore = prev[j];
            bestJ = j;
        }
    }
    return {
        score: bestScore,
        startCharIdx: bestJ >= 0 ? prevStart[bestJ] : -1,
        endCharIdx: bestJ > 0 ? bestJ - 1 : -1,
    };
}

export class QuranTrackerSession {
    constructor(wordIndex, opts = {}) {
        this.index = wordIndex;
        this.locked = false;
        this.cursorIdx = 0;
        this.confirmedCursorIdx = 0;
        this.wordsPerSec = 1.4;
        this.lastRealMatchAtMs = 0;
        this.lastGlideAtMs = 0;
        this.glideCarryWords = 0;
        this.hintPage = Number.isInteger(opts.hintPage) ? opts.hintPage : null;
        this.hintSurah = Number.isInteger(opts.hintSurah) ? opts.hintSurah : null;
        this.mistakes = [];
        this.pendingMismatch = null;
        this.pendingSkip = null;
        this.lastMistakeKeyAt = new Map();
        this.lastMatchedPromptWords = [];
        this.seenStrongWordsSet = new Set();
        this.explicitWordLock = false;
        this.trackingOnly = Boolean(opts.trackingOnly);
        this.lastMatchedAtMs = 0;
        this.unmatchedStreak = 0;
        this.offTrack = false;
        this.offTrackPendingAt = 0;
        this.offTrackTargetIdx = null;
        this.autoLockCandidate = null;
        this.remoteVotes = [];
        this.localWindowMode = null;

        if (Number.isInteger(opts.startSurah) && this.index.surahStartIdx.has(opts.startSurah)) {
            this.hintSurah = opts.startSurah;
            this.jumpToWordIdx(this.index.surahStartIdx.get(opts.startSurah), true, false);
        } else if (Number.isInteger(opts.startPage) && this.index.pageStartIdx.has(opts.startPage)) {
            this.hintPage = opts.startPage;
            this.jumpToWordIdx(this.index.pageStartIdx.get(opts.startPage), true, false);
        }
    }

    jumpToWordIdx(flatIdx, lockNow = true, explicitWord = false) {
        const words = this.index.words;
        if (words.length === 0) return null;
        const clamped = Math.max(0, Math.min(words.length - 1, flatIdx));
        this.cursorIdx = clamped;
        this.confirmedCursorIdx = clamped;
        this.locked = lockNow;
        this.explicitWordLock = Boolean(lockNow && explicitWord);
        this.pendingMismatch = null;
        this.pendingSkip = null;
        this.seenStrongWordsSet.clear();
        this.lastMatchedAtMs = 0;
        this.lastRealMatchAtMs = 0;
        this.lastGlideAtMs = 0;
        this.glideCarryWords = 0;
        this.unmatchedStreak = 0;
        this.offTrack = false;
        this.offTrackPendingAt = 0;
        this.offTrackTargetIdx = null;
        this.autoLockCandidate = null;
        this.remoteVotes = [];
        this.localWindowMode = null;
        return this.getPositionState();
    }

    setManualSurah(surah) {
        const sNum = Number(surah);
        const idx = this.index.surahStartIdx.get(sNum);
        if (idx == null) return null;
        this.hintSurah = sNum;
        return this.jumpToWordIdx(idx, true, false);
    }

    setManualPage(page) {
        const pNum = Number(page);
        const idx = this.index.pageStartIdx.get(pNum);
        if (idx == null) return null;
        this.hintPage = pNum;
        return this.jumpToWordIdx(idx, true, false);
    }

    setAutoDetectMode() {
        this.locked = false;
        this.explicitWordLock = false;
        this.confirmedCursorIdx = this.cursorIdx;
        this.pendingMismatch = null;
        this.pendingSkip = null;
        this.seenStrongWordsSet.clear();
        this.lastMatchedAtMs = 0;
        this.lastRealMatchAtMs = 0;
        this.lastGlideAtMs = 0;
        this.glideCarryWords = 0;
        this.unmatchedStreak = 0;
        this.offTrack = false;
        this.offTrackPendingAt = 0;
        this.offTrackTargetIdx = null;
        this.autoLockCandidate = null;
        this.remoteVotes = [];
        this.localWindowMode = null;
        return this.getPositionState();
    }

    _applyAutoLock(targetIdx, nowMs) {
        this.cursorIdx = targetIdx;
        this.confirmedCursorIdx = targetIdx;
        this.locked = true;
        this.seenStrongWordsSet.add(this.cursorIdx);
        this.autoLockCandidate = null;
        this.localWindowMode = null;
        this.pendingMismatch = null;
        this.lastMatchedAtMs = nowMs;
        this.lastRealMatchAtMs = nowMs;
        this.lastGlideAtMs = nowMs;
        this.glideCarryWords = 0;
        this.unmatchedStreak = 0;
        this.offTrack = false;
        this.offTrackPendingAt = 0;
        this.offTrackTargetIdx = null;
        this.remoteVotes = [];
        const locWord = this.index.words[this.cursorIdx];
        if (locWord) {
            this.hintPage = locWord.page;
            this.hintSurah = locWord.surah;
        }
        return this.getPositionState();
    }

    primeLocalWindow(centerPage, { strict = false, lockToPageStart = true, recentTranscript = '' } = {}) {
        const p = Math.max(1, Math.min(604, Math.trunc(Number(centerPage) || 1)));
        const minPage = Math.max(1, p - 1);
        const maxPage = Math.min(604, p + 1);

        if (lockToPageStart && this.index.pageStartIdx.has(p)) {
            this.hintPage = p;
            this.jumpToWordIdx(this.index.pageStartIdx.get(p), true, false);
            this.localWindowMode = { minPage, maxPage, centerPage: p, strict: Boolean(strict) };
            return { state: this.getPositionState(), matched: false };
        }

        const wasLockedOffTrack = Boolean(this.locked && this.offTrack);
        if (!wasLockedOffTrack) {
            this.locked = false;
            this.offTrack = false;
            this.offTrackPendingAt = 0;
            this.offTrackTargetIdx = null;
        }
        this.explicitWordLock = false;
        this.confirmedCursorIdx = this.cursorIdx;
        this.pendingMismatch = null;
        this.pendingSkip = null;
        if (!wasLockedOffTrack) {
            this.seenStrongWordsSet.clear();
        }
        this.lastMatchedAtMs = 0;
        this.lastRealMatchAtMs = 0;
        this.lastGlideAtMs = 0;
        this.glideCarryWords = 0;
        this.unmatchedStreak = 0;
        this.autoLockCandidate = null;
        this.remoteVotes = [];
        this.hintPage = p;
        this.localWindowMode = { minPage, maxPage, centerPage: p, strict: Boolean(strict) };

        if (recentTranscript) {
            const spokenTokens = stripNonVersePreamble(expandSpokenTokens(recentTranscript));
            if (spokenTokens.length >= 3) {
                const located = this._locateWithinPages(spokenTokens, minPage, maxPage, p);
                if (located && located.matchedCount >= 3 && (!located.ambiguous || located.matchedCount >= 4)) {
                    const state = this._applyAutoLock(located.endFlatIdx, Date.now());
                    return { state, matched: true, immediateLocalMatch: true };
                }
            }
        }

        return { state: this.getPositionState(), matched: false };
    }

    prepareResume() {
        this.explicitWordLock = false;
        this.confirmedCursorIdx = this.cursorIdx;
        this.pendingMismatch = null;
        this.pendingSkip = null;
        this.seenStrongWordsSet.clear();
        this.lastMatchedAtMs = 0;
        this.lastRealMatchAtMs = 0;
        this.lastGlideAtMs = 0;
        this.glideCarryWords = 0;
        this.unmatchedStreak = 0;
        this.offTrack = false;
        this.offTrackPendingAt = 0;
        this.offTrackTargetIdx = null;
        this.autoLockCandidate = null;
        this.remoteVotes = [];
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
        const offWord = this.offTrack && this.offTrackTargetIdx != null
            ? (this.index.words[this.offTrackTargetIdx] || null)
            : null;
        return {
            locked: this.locked,
            cursorIdx: this.cursorIdx,
            page: w ? w.page : 1,
            surah: w ? w.surah : 1,
            ayah: w ? w.ayah : 1,
            wordIdx: w ? w.wordIdx : 0,
            totalWordsInAyah: w ? w.totalWordsInAyah : 1,
            uthmaniWord: w ? w.uthmani : '',
            offTrack: Boolean(this.offTrack),
            offTrackTargetIdx: this.offTrack ? this.offTrackTargetIdx : null,
            offTrackPage: offWord ? offWord.page : null,
            localSearchRange: this.localWindowMode?.strict
                ? { minPage: this.localWindowMode.minPage, maxPage: this.localWindowMode.maxPage }
                : null,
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

    _locateWithinPages(spokenTokens, minPage, maxPage, centerPage = null) {
        if (!Array.isArray(spokenTokens) || spokenTokens.length < 2) return null;
        const words = this.index.words;
        if (words.length === 0) return null;

        const loPage = Math.max(1, Math.trunc(minPage || 1));
        const hiPage = Math.min(604, Math.trunc(maxPage || loPage));
        const rangeStart = this.index.pageStartIdx.get(loPage) ?? 0;
        const nextPageStart = this.index.pageStartIdx.get(hiPage + 1);
        const rangeEnd = nextPageStart != null ? Math.min(words.length, nextPageStart) : words.length;
        if (rangeEnd <= rangeStart) return null;

        const allowSoft = this.trackingOnly;
        const candidateStarts = new Set();
        for (let i = rangeStart; i < rangeEnd; i++) {
            const w = words[i];
            for (let t = 0; t < spokenTokens.length; t++) {
                if (tokensMatch(spokenTokens[t], w, allowSoft) > 0) {
                    candidateStarts.add(Math.max(rangeStart, i - t - 1));
                }
            }
        }
        if (candidateStarts.size === 0 && spokenTokens.length >= 3) {
            for (let i = rangeStart; i < rangeEnd; i += 4) {
                candidateStarts.add(i);
            }
        }
        if (candidateStarts.size === 0) return null;

        const scored = [];
        const evaluated = new Set();
        for (const startPos of candidateStarts) {
            if (evaluated.has(startPos)) continue;
            evaluated.add(startPos);

            const lo = Math.max(rangeStart, startPos - 2);
            const hi = Math.min(rangeEnd, startPos + spokenTokens.length + 7);
            if (hi <= lo) continue;
            const slice = words.slice(lo, hi);
            const aln = alignWindow(spokenTokens, slice, { allowSoft });
            const matchedCount = aln.ops.filter(o => o.type === 'match').length;
            if (matchedCount < 3) continue;

            const ratio = matchedCount / spokenTokens.length;
            if (ratio < 0.45 && matchedCount < 4) continue;

            const endFlatIdx = lo + Math.max(0, aln.endTargetOffset);
            const endWord = words[endFlatIdx] || slice[Math.max(0, aln.endTargetOffset)];
            let bonus = 0;
            if (centerPage && endWord && endWord.page === centerPage) {
                bonus += 0.35;
            }
            if (endWord && Math.abs(endFlatIdx - this.cursorIdx) <= 45) {
                bonus += 0.25;
            }
            scored.push({
                totalScore: aln.score + bonus,
                matchedCount,
                endFlatIdx,
                surah: endWord ? endWord.surah : 0,
            });
        }

        if (scored.length === 0) return null;
        scored.sort((a, b) => b.totalScore - a.totalScore);
        const best = scored[0];
        const secondBest = scored.find(
            c => c.surah !== best.surah || Math.abs(c.endFlatIdx - best.endFlatIdx) > 18
        ) || null;
        const ambiguous = Boolean(secondBest && best.totalScore - secondBest.totalScore < 1.2);
        return {
            totalScore: best.totalScore,
            matchedCount: best.matchedCount,
            endFlatIdx: best.endFlatIdx,
            ambiguous,
        };
    }

    _autoLocate(spokenTokens) {
        if (spokenTokens.length < 3) return null;

        const words = this.index.words;
        const allowSoft = this.trackingOnly;
        const scored = [];
        const evaluatedStarts = new Set();

        const scoreCandidateStarts = (candList) => {
            for (const candStart of candList) {
                if (evaluatedStarts.has(candStart)) continue;
                evaluatedStarts.add(candStart);

                const lo = Math.max(0, candStart - spokenTokens.length - 3);
                const hi = Math.min(words.length, candStart + spokenTokens.length + 6);
                const slice = words.slice(lo, hi);
                const aln = alignWindow(spokenTokens, slice, { allowSoft });
                const matchedCount = aln.ops.filter(o => o.type === 'match').length;
                if (matchedCount < 3) continue;

                const ratio = matchedCount / spokenTokens.length;
                if (ratio < 0.45 && matchedCount < 5) continue;

                let bonus = 0;
                const endFlatIdx = lo + Math.max(0, aln.endTargetOffset);
                const endWord = words[endFlatIdx] || slice[Math.max(0, aln.endTargetOffset)];
                if (this.hintPage && endWord && Math.abs(endWord.page - this.hintPage) <= 2) bonus += 1.5;
                if (this.hintSurah && endWord && endWord.surah === this.hintSurah) {
                    bonus += 1.2;
                    if (this.locked && endFlatIdx > this.confirmedCursorIdx && endFlatIdx <= this.confirmedCursorIdx + 320) {
                        bonus += 1.4;
                    }
                }
                if (this.locked && this.cursorIdx >= 0 && endFlatIdx >= this.cursorIdx && endFlatIdx <= this.cursorIdx + 220) {
                    bonus += 1.8;
                }

                scored.push({
                    totalScore: aln.score + bonus,
                    matchedCount,
                    endFlatIdx,
                    surah: endWord ? endWord.surah : 0,
                });
            }
        };

        // 1. Primary path: collect adjacent bigram hits sorted rarest-first so common openings
        // (e.g. "الذين آمنوا", "إن الله") never starve late Surahs in Juz 28-30.
        const collectRarest = (hitsList, cap, maxBucketWhenLarge) => {
            hitsList.sort((a, b) => a.hits.length - b.hits.length);
            const out = new Set();
            for (const entry of hitsList) {
                if (maxBucketWhenLarge && out.size >= 40 && entry.hits.length > maxBucketWhenLarge) continue;
                for (const h of entry.hits) {
                    if (evaluatedStarts.has(h)) continue;
                    if (out.size >= cap) break;
                    out.add(h);
                }
                if (out.size >= cap) break;
            }
            return out;
        };

        const bigramHitsList = [];
        for (let i = 0; i < spokenTokens.length - 1; i++) {
            const bg = `${toPhoneticSkeleton(spokenTokens[i])} ${toPhoneticSkeleton(spokenTokens[i + 1])}`;
            const hits = this.index.bigramMap.get(bg);
            if (hits && hits.length > 0) bigramHitsList.push({ hits });
        }
        if (bigramHitsList.length > 0) {
            scoreCandidateStarts(collectRarest(bigramHitsList, 320, 260));
        }

        // 2. Exact rare unigram fallback (when every adjacent bigram had a 1-word ASR typo)
        if (!scored.some(c => c.matchedCount >= 4) && this.index.unigramMap) {
            const unigramHitsList = [];
            const seenSkels = new Set();
            for (const tok of spokenTokens) {
                const skel = toPhoneticSkeleton(tok);
                if (skel.length < 3 || seenSkels.has(skel)) continue;
                seenSkels.add(skel);
                const hits = this.index.unigramMap.get(skel);
                if (hits && hits.length > 0 && hits.length <= 80) unigramHitsList.push({ hits });
            }
            if (unigramHitsList.length > 0) {
                scoreCandidateStarts(collectRarest(unigramHitsList, 160, 0));
            }
        }

        // 3. Soft phonetic fallback in trackingOnly mode (tolerates Zoom distortion & dialectal shifts like ق/ك, ض/ظ, ث/ص)
        if (allowSoft && !scored.some(c => c.matchedCount >= 3) && this.index.softBigramMap) {
            const softBgList = [];
            for (let i = 0; i < spokenTokens.length - 1; i++) {
                const bg = `${toSoftPhonetic(spokenTokens[i])} ${toSoftPhonetic(spokenTokens[i + 1])}`;
                const hits = this.index.softBigramMap.get(bg);
                if (hits && hits.length > 0) softBgList.push({ hits });
            }
            if (softBgList.length > 0) {
                scoreCandidateStarts(collectRarest(softBgList, 240, 280));
            }
        }
        if (allowSoft && !scored.some(c => c.matchedCount >= 3) && this.index.softUnigramMap) {
            const softUniList = [];
            const seenSoft = new Set();
            for (const tok of spokenTokens) {
                const sf = toSoftPhonetic(tok);
                if (sf.length < 3 || seenSoft.has(sf)) continue;
                seenSoft.add(sf);
                const hits = this.index.softUnigramMap.get(sf);
                if (hits && hits.length > 0 && hits.length <= 80) softUniList.push({ hits });
            }
            if (softUniList.length > 0) {
                scoreCandidateStarts(collectRarest(softUniList, 140, 0));
            }
        }

        if (scored.length === 0) return null;
        scored.sort((a, b) => b.totalScore - a.totalScore);
        const best = scored[0];
        const secondBest = scored.find(
            c => c.surah !== best.surah || Math.abs(c.endFlatIdx - best.endFlatIdx) > 30
        ) || null;
        const ambiguous = Boolean(secondBest && best.totalScore - secondBest.totalScore < 1.5);

        return {
            totalScore: best.totalScore,
            matchedCount: best.matchedCount,
            endFlatIdx: best.endFlatIdx,
            ambiguous,
        };
    }

    _matchSpacelessStream(spokenTokens) {
        if (!this.trackingOnly || !this.locked || spokenTokens.length < 2) return null;
        const spStream = spokenTokens.map(toStreamPhonetic).join('');
        if (spStream.length < 9) return null;

        const words = this.index.words;
        const anchor = Math.max(0, this.confirmedCursorIdx);
        const lo = Math.max(0, anchor - 8);
        const hi = Math.min(words.length, Math.max(anchor, this.cursorIdx) + 25);
        if (hi <= lo) return null;

        let tgtStream = '';
        const charToWordIdx = [];
        for (let k = lo; k < hi; k++) {
            const st = words[k].stream || words[k].norm || '';
            if (!st) continue;
            tgtStream += st;
            for (let c = 0; c < st.length; c++) {
                charToWordIdx.push(words[k].idx);
            }
        }
        if (tgtStream.length < 9) return null;

        const aln = alignCharStream(spStream, tgtStream);
        if (aln.endCharIdx < 0 || aln.score < spStream.length * 0.42) return null;

        const startChar = Math.max(0, aln.startCharIdx);
        const spannedWords = new Set(charToWordIdx.slice(startChar, aln.endCharIdx + 1));
        if (spannedWords.size < 3) return null;

        return charToWordIdx[aln.endCharIdx];
    }

    _confirmAutoLock(located, nowMs) {
        if (!located || located.matchedCount < 3) return false;
        if (located.matchedCount < 4 && located.ambiguous) return false;
        const locWord = this.index.words[located.endFlatIdx];
        if (!locWord) return false;

        if (located.matchedCount >= 5 && !located.ambiguous) {
            this.autoLockCandidate = null;
            return true;
        }

        const cand = this.autoLockCandidate;
        if (
            cand &&
            nowMs - cand.at <= 7000 &&
            locWord.surah === cand.surah &&
            located.endFlatIdx >= cand.endFlatIdx - 10 &&
            located.endFlatIdx <= cand.endFlatIdx + 45
        ) {
            this.autoLockCandidate = null;
            return true;
        }

        this.autoLockCandidate = {
            surah: locWord.surah,
            endFlatIdx: located.endFlatIdx,
            at: nowMs,
        };
        return false;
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

            if (this.localWindowMode?.strict) {
                const localHit = this._locateWithinPages(
                    spokenTokens,
                    this.localWindowMode.minPage,
                    this.localWindowMode.maxPage,
                    this.localWindowMode.centerPage
                );
                const strongLocal = Boolean(
                    localHit &&
                    localHit.matchedCount >= 3 &&
                    (!localHit.ambiguous || localHit.matchedCount >= 4)
                );
                if (!strongLocal && !this._confirmAutoLock(localHit, nowMs)) {
                    return { state: this.getPositionState(), newMistake: null, matched: false, localSearching: true };
                }
                const state = this._applyAutoLock(localHit.endFlatIdx, nowMs);
                return { state, newMistake: null, matched: true, autoLocked: true };
            }

            if (this.localWindowMode && !this.localWindowMode.strict) {
                const preferredHit = this._locateWithinPages(
                    spokenTokens,
                    this.localWindowMode.minPage,
                    this.localWindowMode.maxPage,
                    this.localWindowMode.centerPage
                );
                if (preferredHit && preferredHit.matchedCount >= 3 && (!preferredHit.ambiguous || preferredHit.matchedCount >= 4)) {
                    const state = this._applyAutoLock(preferredHit.endFlatIdx, nowMs);
                    return { state, newMistake: null, matched: true, autoLocked: true };
                }
            }

            const located = this._autoLocate(spokenTokens);
            if (!this._confirmAutoLock(located, nowMs)) {
                return { state: this.getPositionState(), newMistake: null, matched: false };
            }
            const state = this._applyAutoLock(located.endFlatIdx, nowMs);
            return { state, newMistake: null, matched: true, autoLocked: true };
        }

        const words = this.index.words;
        const lookahead = this.trackingOnly ? 22 : 24;
        const searchAnchor = this.trackingOnly ? Math.min(this.confirmedCursorIdx, this.cursorIdx) : this.cursorIdx;
        const winStart = Math.max(0, searchAnchor - (this.trackingOnly ? 10 : 20));
        const winEnd = Math.min(words.length, Math.max(this.confirmedCursorIdx, this.cursorIdx) + lookahead);
        const windowSlice = words.slice(winStart, winEnd);

        const evaluateWindowTokens = (toks) => {
            const localAln = alignWindow(toks, windowSlice, { allowSoft: this.trackingOnly });
            let opsMatched = localAln.ops.filter(o => o.type === 'match');

            // Trim unreliable rightmost edge match when Whisper cuts off a trailing word mid-syllable
            // (e.g. "عَلَيْهِمْ أَنْفُ..." transcribed as "عَلَيْهِمْ أَنْ" falsely matching "أَنْ" several words ahead)
            while (opsMatched.length >= 2) {
                const lastM = opsMatched[opsMatched.length - 1];
                const prevM = opsMatched[opsMatched.length - 2];
                const edgeTok = toks[lastM.spokenIdx] || '';
                const hasTargetGapBeforeEdge = lastM.targetIdx - prevM.targetIdx > 1;
                const atRightEdge = lastM.spokenIdx >= toks.length - 1;
                if (atRightEdge && edgeTok.length <= 3 && hasTargetGapBeforeEdge) {
                    opsMatched = opsMatched.slice(0, -1);
                } else {
                    break;
                }
            }

            const ratio = toks.length > 0 ? (opsMatched.length / toks.length) : 0;
            const firstFlat = opsMatched.length > 0 ? winStart + opsMatched[0].targetIdx : -1;
            const lastFlat = opsMatched.length > 0 ? winStart + opsMatched[opsMatched.length - 1].targetIdx : -1;
            const gap = firstFlat - (this.cursorIdx + 1);
            const contiguousRun = getMaxContiguousRun(opsMatched);

            let allowed = false;
            if (this.trackingOnly) {
                const strongBackOrLocal = (opsMatched.length >= 2 && ratio >= 0.45) || (contiguousRun >= 3 && ratio >= 0.35);
                if (gap <= 4) {
                    // Reject weak backward coincidences (e.g. 2 common words out of 7 from another page)
                    allowed = lastFlat <= this.cursorIdx
                        ? ((opsMatched.length >= 2 && ratio >= 0.55) || contiguousRun >= 3)
                        : strongBackOrLocal;
                } else if (gap <= 12) {
                    allowed = opsMatched.length >= 3 && (ratio >= 0.45 || contiguousRun >= 3);
                } else if (gap <= 22) {
                    allowed = opsMatched.length >= 3 && ratio >= 0.55;
                }
            } else if (opsMatched.length >= 2 && ratio >= 0.5) {
                if (gap <= 2) {
                    allowed = true;
                } else if (gap <= 8) {
                    allowed = opsMatched.length >= 3 && ratio >= 0.6;
                } else {
                    allowed = opsMatched.length >= 4 && ratio >= 0.7;
                }
            }

            return {
                toks,
                aln: localAln,
                matchOps: opsMatched,
                matchRatio: ratio,
                candidateFirstFlat: firstFlat,
                candidateLastFlat: lastFlat,
                gapAhead: gap,
                contiguousRun,
                jumpAllowed: allowed,
            };
        };

        let evalRes = evaluateWindowTokens(spokenTokens);

        // If a noisy/overlapping prefix dragged down the whole window's matchRatio while the student's
        // newest spoken words cleanly advance forward inside the local window, match the trailing 5 tokens.
        if (this.trackingOnly && !evalRes.jumpAllowed && spokenTokens.length >= 6) {
            const tailRes = evaluateWindowTokens(spokenTokens.slice(-5));
            if (
                tailRes.jumpAllowed &&
                tailRes.matchOps.length >= 3 &&
                tailRes.matchRatio >= 0.6 &&
                tailRes.candidateLastFlat > this.cursorIdx
            ) {
                evalRes = tailRes;
            }
        }

        const evalTokens = evalRes.toks;
        const aln = evalRes.aln;
        const matchOps = evalRes.matchOps;
        const matchRatio = evalRes.matchRatio;
        const candidateFirstFlat = evalRes.candidateFirstFlat;
        const candidateLastFlat = evalRes.candidateLastFlat;
        const gapAhead = evalRes.gapAhead;

        // While already offTrack, do NOT snap back out of red alert on a coincidental 2-word overlap;
        // require a clear 4+ word / >= 0.65 match near the cursor to clear offTrack.
        const jumpAllowed = evalRes.jumpAllowed && (
            !this.offTrack || (matchOps.length >= 4 && matchRatio >= 0.65)
        );

        // Helper: check if a target word was merged/split at a spoken word boundary (e.g. ملجا من vs من جامن, ان لا vs الا)
        const isMergedOrSplitInSpoken = (arr, idx) => {
            const curr = arr[idx]?.norm || '';
            const prev = idx > 0 ? (arr[idx - 1]?.norm || '') : '';
            const next = idx + 1 < arr.length ? (arr[idx + 1]?.norm || '') : '';
            if ((prev + curr === 'انلا' || curr + next === 'انلا') && evalTokens.includes('الا')) return true;

            const pairs = [];
            if (prev && curr) pairs.push(toPhoneticSkeleton(prev + curr));
            if (curr && next) pairs.push(toPhoneticSkeleton(curr + next));
            for (const tPair of pairs) {
                if (!tPair || tPair.length < 4) continue;
                for (let s = 0; s < evalTokens.length; s++) {
                    const s1 = toPhoneticSkeleton(evalTokens[s]);
                    if (s1.length >= 4 && boundedEditDistance(tPair, s1, 1) <= 1) return true;
                    if (s + 1 < evalTokens.length) {
                        const s2 = toPhoneticSkeleton(evalTokens[s] + evalTokens[s + 1]);
                        if (s2.length >= 4 && boundedEditDistance(tPair, s2, 1) <= 1) return true;
                    }
                }
            }
            return false;
        };

        const isBoundarySplitOrMerge = (op) => {
            const tIdx = op.targetIdx ?? 0;
            if (isMergedOrSplitInSpoken(windowSlice, tIdx)) return true;

            const spIdx = op.spokenIdx ?? (tIdx > 0 ? Math.min(evalTokens.length - 1, Math.max(0, tIdx - (matchOps[0]?.targetIdx ?? 0))) : 0);
            const spStart = Math.max(0, spIdx - 1);
            const spEnd = Math.min(evalTokens.length, spIdx + 2);
            const tStart = Math.max(0, tIdx - 1);
            const tEnd = Math.min(windowSlice.length, tIdx + 2);

            const spJoined = toPhoneticSkeleton(evalTokens.slice(spStart, spEnd).join(''));
            const tJoined = toPhoneticSkeleton(windowSlice.slice(tStart, tEnd).map(w => w.norm).join(''));
            if (spJoined && tJoined && boundedEditDistance(spJoined, tJoined, 2) <= 2) return true;

            const tCurr = windowSlice[tIdx]?.norm || '';
            const spTwo = evalTokens.slice(Math.max(0, spIdx), Math.min(evalTokens.length, spIdx + 2)).join('');
            if (spTwo === 'انلا' && tCurr === 'الا') return true;
            return false;
        };

        if (jumpAllowed) {
            this.lastMatchedAtMs = nowMs;
            if (this.lastRealMatchAtMs > 0 && candidateLastFlat > this.confirmedCursorIdx) {
                const dtSec = (nowMs - this.lastRealMatchAtMs) / 1000;
                if (dtSec >= 0.5 && dtSec <= 8.0) {
                    const inst = (candidateLastFlat - this.confirmedCursorIdx) / dtSec;
                    if (inst >= 0.4 && inst <= 3.5) {
                        this.wordsPerSec = Math.max(0.8, Math.min(2.4, this.wordsPerSec * 0.65 + inst * 0.35));
                    }
                }
            }
            this.lastRealMatchAtMs = nowMs;
            this.lastGlideAtMs = nowMs;
            this.glideCarryWords = 0;
            this.unmatchedStreak = 0;
            this.offTrack = false;
            this.offTrackPendingAt = 0;
            this.offTrackTargetIdx = null;
            this.localWindowMode = null;
            this.remoteVotes = [];
            const matchedWord = words[Math.max(0, candidateLastFlat)];
            if (matchedWord) {
                this.hintPage = matchedWord.page;
                this.hintSurah = matchedWord.surah;
            }
            for (const mo of matchOps) {
                this.seenStrongWordsSet.add(winStart + mo.targetIdx);
            }

            // Confirm any held 1-word skip from the previous frame unless this frame recovers or merges it
            let newMistake = null;
            if (this.pendingSkip) {
                const psIdx = this.pendingSkip.targetIdx;
                if (nowMs - this.pendingSkip.atMs > 4500) {
                    this.pendingSkip = null;
                } else if (this.seenStrongWordsSet.has(psIdx) || isMergedOrSplitInSpoken(words, psIdx)) {
                    this.pendingSkip = null;
                } else if (candidateLastFlat > psIdx && nowMs - this.pendingSkip.atMs >= 150) {
                    newMistake = this._recordMistake({
                        type: 'skipped',
                        targetWord: this.pendingSkip.targetWord,
                        heardText: evalTokens.slice(0, 3).join(' '),
                        nowMs,
                    });
                    this.pendingSkip = null;
                }
            }

            const prevConfirmed = this.confirmedCursorIdx;
            if (candidateLastFlat > this.confirmedCursorIdx) {
                this.confirmedCursorIdx = candidateLastFlat;
            }

            if (candidateLastFlat <= this.cursorIdx) {
                // If cursor had predictively glided slightly past the true confirmed word, pull cursor cleanly back to reality
                if (this.trackingOnly && candidateLastFlat > prevConfirmed) {
                    this.cursorIdx = candidateLastFlat;
                    this.pendingMismatch = null;
                    return { state: this.getPositionState(), newMistake, matched: true };
                }
                this.pendingMismatch = null;
                return { state: this.getPositionState(), newMistake, matched: true, repeated: true };
            }

            // Detect bounded mistakes STRICTLY inside interior matched anchors (ignoring sliding-window edge cuts!)
            const interiorMatches = matchOps.filter(o => o.spokenIdx >= 0 && o.spokenIdx <= evalTokens.length - 1);
            const firstOpIdx = aln.ops.indexOf(matchOps[0]);
            const lastOpIdx = aln.ops.lastIndexOf(matchOps[matchOps.length - 1]);

            let setPendingMismatchNow = false;
            if (!newMistake && firstOpIdx >= 0 && lastOpIdx > firstOpIdx && interiorMatches.length >= 2) {
                const interiorOps = aln.ops.slice(firstOpIdx + 1, lastOpIdx);
                const badOps = interiorOps.filter(o => (o.type === 'sub' || o.type === 'del') && !isBoundarySplitOrMerge(o));
                const badOp = badOps[0];
                if (badOp) {
                    const targetWord = windowSlice[badOp.targetIdx];
                    const heardToken = badOp.type === 'sub' ? evalTokens[badOp.spokenIdx] : '';
                    if (
                        targetWord &&
                        targetWord.idx >= this.cursorIdx - 1 &&
                        !this.seenStrongWordsSet.has(targetWord.idx)
                    ) {
                        const isCleanMultiDel = badOp.type === 'del' && badOps.every(o => o.type === 'del') && badOps.length >= 2 && matchRatio >= 0.8;
                        if (isCleanMultiDel) {
                            newMistake = this._recordMistake({
                                type: 'skipped',
                                targetWord,
                                heardText: heardToken,
                                nowMs,
                            });
                            this.pendingSkip = null;
                        } else if (badOp.type === 'del') {
                            if (this.pendingSkip && this.pendingSkip.targetIdx === targetWord.idx && nowMs - this.pendingSkip.atMs < 4500) {
                                newMistake = this._recordMistake({
                                    type: 'skipped',
                                    targetWord,
                                    heardText: heardToken,
                                    nowMs,
                                });
                                this.pendingSkip = null;
                            } else {
                                this.pendingSkip = { atMs: nowMs, targetIdx: targetWord.idx, targetWord };
                            }
                        } else {
                            // Wrong word ('sub'): emit directly on clean interior anchor frames (>= 75% match over 5+ words),
                            // otherwise confirm across 2 frames so single-frame ASR slurs never flash false red
                            const highConfidenceInteriorSub = matchRatio >= 0.75 && evalTokens.length >= 5;
                            if (
                                highConfidenceInteriorSub ||
                                (this.pendingMismatch &&
                                    this.pendingMismatch.expectedIdx === targetWord.idx &&
                                    nowMs - this.pendingMismatch.atMs < 4500)
                            ) {
                                newMistake = this._recordMistake({
                                    type: 'wrong_word',
                                    targetWord,
                                    heardText: heardToken,
                                    nowMs,
                                });
                                this.pendingMismatch = null;
                            } else {
                                this.pendingMismatch = { atMs: nowMs, key: heardToken, expectedIdx: targetWord.idx };
                                setPendingMismatchNow = true;
                            }
                        }
                    }
                }
            }

            // Detect forward gap from cursorIdx + 1 only if student skipped words NOT already seen
            if (!newMistake && gapAhead >= 1 && gapAhead <= 20 && matchOps.length >= 3) {
                const unseenSkipped = [];
                for (let k = this.cursorIdx + 1; k < candidateFirstFlat; k++) {
                    if (!this.seenStrongWordsSet.has(k) && !isMergedOrSplitInSpoken(words, k)) {
                        unseenSkipped.push(words[k]);
                    }
                }
                if (unseenSkipped.length >= 2 && matchRatio >= 0.8) {
                    newMistake = this._recordMistake({
                        type: 'skipped',
                        targetWord: unseenSkipped[0],
                        heardText: evalTokens.slice(0, 3).join(' '),
                        nowMs,
                    });
                    this.pendingSkip = null;
                } else if (unseenSkipped.length >= 1) {
                    const onlyWord = unseenSkipped[0];
                    if (this.pendingSkip && this.pendingSkip.targetIdx === onlyWord.idx && nowMs - this.pendingSkip.atMs < 4500) {
                        newMistake = this._recordMistake({
                            type: 'skipped',
                            targetWord: onlyWord,
                            heardText: evalTokens.slice(0, 3).join(' '),
                            nowMs,
                        });
                        this.pendingSkip = null;
                    } else {
                        this.pendingSkip = { atMs: nowMs, targetIdx: onlyWord.idx, targetWord: onlyWord };
                    }
                }
            }

            if (candidateLastFlat > this.cursorIdx) {
                // Only advance onto the right-most reliable anchor (if trailing word was unmatched, cursor stops cleanly on last match)
                this.cursorIdx = candidateLastFlat;
            }

            // Hold trailing mismatch for confirmation ONLY if the trailing word isn't an edge cut of <= 2 chars or ASR split
            if (!newMistake && lastOpIdx >= 0 && lastOpIdx < aln.ops.length - 1) {
                const trailingBad = aln.ops.slice(lastOpIdx + 1).find(o => (o.type === 'sub' || o.type === 'ins') && !isBoundarySplitOrMerge(o));
                const expectedNext = words[Math.min(words.length - 1, this.cursorIdx + 1)];
                if (trailingBad && expectedNext && !this.seenStrongWordsSet.has(expectedNext.idx)) {
                    const trailingHeard = evalTokens[trailingBad.spokenIdx] || '';
                    if (trailingHeard.length >= 3 && trailingBad.spokenIdx < evalTokens.length - 1) {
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
            }

            if (!setPendingMismatchNow) {
                this.pendingMismatch = null;
            }
            return { state: this.getPositionState(), newMistake, matched: true };
        }

        if (this.localWindowMode?.strict) {
            const localHit = this._locateWithinPages(
                spokenTokens,
                this.localWindowMode.minPage,
                this.localWindowMode.maxPage,
                this.localWindowMode.centerPage
            );
            const strongLocal = Boolean(
                localHit &&
                localHit.matchedCount >= 3 &&
                (!localHit.ambiguous || localHit.matchedCount >= 4)
            );
            if (strongLocal || this._confirmAutoLock(localHit, nowMs)) {
                const state = this._applyAutoLock(localHit.endFlatIdx, nowMs);
                return { state, newMistake: null, matched: true, autoLocked: true };
            }
            return {
                state: this.getPositionState(),
                newMistake: null,
                matched: false,
                offTrack: Boolean(this.offTrack),
                localSearching: true,
            };
        }

        // If user only opened a surah/page context (haven't clicked a word or matched words here yet)
        // and the student begins reading elsewhere (e.g. ayah 118 of the surah or mid-page), snap cleanly after confirmation.
        if (this.seenStrongWordsSet.size === 0 && !this.explicitWordLock && spokenTokens.length >= 3) {
            if (this.localWindowMode) {
                const preferredHit = this._locateWithinPages(
                    spokenTokens,
                    this.localWindowMode.minPage,
                    this.localWindowMode.maxPage,
                    this.localWindowMode.centerPage
                );
                if (
                    preferredHit &&
                    preferredHit.matchedCount >= 3 &&
                    (!preferredHit.ambiguous || preferredHit.matchedCount >= 4)
                ) {
                    const state = this._applyAutoLock(preferredHit.endFlatIdx, nowMs);
                    return { state, newMistake: null, matched: true, autoLocked: true };
                }
            }

            const located = this._autoLocate(spokenTokens);
            if (this._confirmAutoLock(located, nowMs)) {
                const state = this._applyAutoLock(located.endFlatIdx, nowMs);
                return { state, newMistake: null, matched: true, autoLocked: true };
            }
        }

        if (spokenTokens.length >= 3) {
            this.unmatchedStreak++;
        }

        // Spaceless stream alignment rescue (trackingOnly): catches tajwid merges/splits like "وَسَطَلْتَ كُنُوا" or "إِنَّ كَيْدًا"
        if (this.trackingOnly && this.locked && !this.offTrack) {
            const streamTargetIdx = this._matchSpacelessStream(spokenTokens);
            if (streamTargetIdx != null && streamTargetIdx >= this.confirmedCursorIdx - 5) {
                if (streamTargetIdx > this.confirmedCursorIdx) {
                    this.confirmedCursorIdx = streamTargetIdx;
                }
                if (streamTargetIdx >= this.confirmedCursorIdx) {
                    this.cursorIdx = streamTargetIdx;
                }
                this.unmatchedStreak = 0;
                this.lastMatchedAtMs = nowMs;
                this.lastRealMatchAtMs = nowMs;
                this.lastGlideAtMs = nowMs;
                this.glideCarryWords = 0;
                this.remoteVotes = [];
                this.seenStrongWordsSet.add(streamTargetIdx);
                const stWord = words[this.cursorIdx];
                if (stWord) {
                    this.hintPage = stWord.page;
                    this.hintSurah = stWord.surah;
                }
                return { state: this.getPositionState(), newMistake: null, matched: true, streamMatched: true };
            }
        }

        // Stall-recovery auto-relocate & rolling neighborhood offTrack vote in trackingOnly mode
        let remoteVoteAdded = false;
        if (
            this.trackingOnly &&
            spokenTokens.length >= 3 &&
            (this.unmatchedStreak >= 1 || (this.lastMatchedAtMs > 0 && nowMs - this.lastMatchedAtMs >= 1500) || this.offTrack)
        ) {
            const located = this._autoLocate(spokenTokens);
            if (located) {
                const MAX_GREEN_WORDS = 22;
                const refAnchor = this.confirmedCursorIdx > 0 ? this.confirmedCursorIdx : this.cursorIdx;
                const currWord = words[refAnchor] || words[this.cursorIdx];
                const locWord = words[located.endFlatIdx];
                const dist = Math.abs(located.endFlatIdx - refAnchor);
                const sameSurahWithin5Lines = Boolean(
                    currWord &&
                    locWord &&
                    locWord.surah === currWord.surah &&
                    dist <= MAX_GREEN_WORDS
                );
                const nextSurahWithin5Lines = Boolean(
                    currWord &&
                    locWord &&
                    locWord.surah === currWord.surah + 1 &&
                    located.endFlatIdx > refAnchor &&
                    located.endFlatIdx - refAnchor <= MAX_GREEN_WORDS
                );

                if ((sameSurahWithin5Lines || nextSurahWithin5Lines) && located.matchedCount >= 3 && (!located.ambiguous || located.matchedCount >= 4)) {
                    this.cursorIdx = located.endFlatIdx;
                    this.confirmedCursorIdx = located.endFlatIdx;
                    this.locked = true;
                    this.pendingMismatch = null;
                    this.pendingSkip = null;
                    this.unmatchedStreak = 0;
                    this.lastMatchedAtMs = nowMs;
                    this.lastRealMatchAtMs = nowMs;
                    this.lastGlideAtMs = nowMs;
                    this.glideCarryWords = 0;
                    this.offTrack = false;
                    this.offTrackPendingAt = 0;
                    this.offTrackTargetIdx = null;
                    this.remoteVotes = [];
                    this.seenStrongWordsSet.add(located.endFlatIdx);
                    if (locWord) {
                        this.hintPage = locWord.page;
                        this.hintSurah = locWord.surah;
                    }
                    return { state: this.getPositionState(), newMistake: null, matched: true, relocated: true };
                }

                // Already offTrack: keep offTrackTargetIdx updated continuously to where the student is currently reading
                if (this.offTrack && located.matchedCount >= 3) {
                    this.offTrackTargetIdx = located.endFlatIdx;
                    return { state: this.getPositionState(), newMistake: null, matched: false, offTrack: true };
                }

                if (locWord && located.matchedCount >= 3 && (!located.ambiguous || located.matchedCount >= 4) && (this.seenStrongWordsSet.size > 0 || this.explicitWordLock)) {
                    this.remoteVotes = this.remoteVotes.filter(v => nowMs - v.at <= 8000);
                    this.remoteVotes.push({
                        targetIdx: located.endFlatIdx,
                        surah: locWord.surah,
                        matchedCount: located.matchedCount,
                        at: nowMs,
                    });
                    remoteVoteAdded = true;

                    const nb = this.remoteVotes.filter(
                        v => v.surah === locWord.surah && Math.abs(v.targetIdx - located.endFlatIdx) <= 45
                    );
                    const voteWordSum = nb.reduce((acc, v) => acc + v.matchedCount, 0);
                    const highConfRemote = located.matchedCount >= 5 && !located.ambiguous;
                    const multiFrameRemote = nb.length >= 2 && voteWordSum >= 7;

                    if (highConfRemote || multiFrameRemote) {
                        this.offTrack = true;
                        this.offTrackPendingAt = 0;
                        this.offTrackTargetIdx = located.endFlatIdx;
                        return { state: this.getPositionState(), newMistake: null, matched: false, offTrack: true };
                    }
                    this.offTrackPendingAt = this.offTrackPendingAt || nowMs;
                    return { state: this.getPositionState(), newMistake: null, matched: false, pendingOffTrack: true };
                }
            }
        }

        // Predictive momentum glide (trackingOnly): smoothly step forward up to +6 words (~half line) from
        // confirmedCursorIdx while the student is continuously speaking so temporary tajwid/Whisper slurs never freeze the bar.
        if (this.trackingOnly && this.locked && !this.offTrack && !remoteVoteAdded && spokenTokens.length >= 2) {
            const maxHorizon = Math.min(words.length - 1, this.confirmedCursorIdx + 6);
            const refMs = this.lastGlideAtMs || this.lastRealMatchAtMs || nowMs;
            const dtMs = nowMs - refMs;
            if (dtMs > 3000) {
                // Reset momentum cleanly after silence pauses
                this.lastGlideAtMs = nowMs;
                this.glideCarryWords = 0;
            } else if (dtMs > 0 && this.cursorIdx < maxHorizon) {
                this.glideCarryWords += this.wordsPerSec * (dtMs / 1000);
                this.lastGlideAtMs = nowMs;
                const step = Math.min(2, Math.floor(this.glideCarryWords));
                if (step >= 1) {
                    const nextIdx = Math.min(maxHorizon, this.cursorIdx + step);
                    if (nextIdx > this.cursorIdx) {
                        this.cursorIdx = nextIdx;
                        this.glideCarryWords -= step;
                        const gWord = words[this.cursorIdx];
                        if (gWord) {
                            this.hintPage = gWord.page;
                            this.hintSurah = gWord.surah;
                        }
                        return { state: this.getPositionState(), newMistake: null, matched: false, predictive: true };
                    }
                }
            }
        }

        // Only check Mutashabihat jump if Whisper heard 4+ coherent Quran words from another Surah/Ayah
        if (spokenTokens.length >= 4 && matchRatio < 0.5 && (this.seenStrongWordsSet.size > 0 || this.explicitWordLock)) {
            const expectedNext = words[Math.min(words.length - 1, this.cursorIdx + 1)];
            const remote = this._autoLocate(spokenTokens);
            if (remote && Math.abs(remote.endFlatIdx - this.cursorIdx) > 30 && remote.matchedCount >= 4) {
                const snippetKey = spokenTokens.slice(0, 3).join(' ');
                if (this.pendingMismatch && this.pendingMismatch.kind === 'jump' && nowMs - this.pendingMismatch.atMs < 4500) {
                    const mistake = this._recordMistake({
                        type: 'mutashabihat_jump',
                        targetWord: expectedNext,
                        heardText: spokenTokens.join(' '),
                        nowMs,
                    });
                    this.pendingMismatch = null;
                    return { state: this.getPositionState(), newMistake: mistake, matched: false };
                }
                this.pendingMismatch = { atMs: nowMs, kind: 'jump', key: snippetKey, expectedIdx: expectedNext?.idx };
                return { state: this.getPositionState(), newMistake: null, matched: false, pending: true };
            }
        }

        return { state: this.getPositionState(), newMistake: null, matched: false };
    }
}
