const fs = require('node:fs');
const path = require('node:path');
const {
    PDFDocument,
    PDFName,
    PDFRawStream,
    PDFString,
    PDFHexString,
} = require('pdf-lib');
const {
    MUSHAF_620_FRAME,
    MUSHAF_620_PAGE_STARTS,
    QURAN_AYAH_CHAR_LENGTHS,
    getPageVerseCoverage620,
    isSupported620Pdf,
} = require('./mushaf-crop-data');

function findStdPageForVerse(surah, ayah) {
    let matched = 1;
    for (let i = 0; i < MUSHAF_620_PAGE_STARTS.length; i++) {
        const ps = MUSHAF_620_PAGE_STARTS[i];
        if (ps[0] < surah || (ps[0] === surah && ps[1] <= ayah)) {
            matched = i + 1;
        } else {
            break;
        }
    }
    return matched;
}

const TRACKER_ANNOT_AUTHOR = 'QuranTracker';
const AVG_CHARS_PER_LINE = 44;

function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
}

function formatPdfDateUtc(ms = Date.now()) {
    const d = new Date(Number.isFinite(ms) ? ms : Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return (
        'D:' +
        d.getUTCFullYear() +
        pad(d.getUTCMonth() + 1) +
        pad(d.getUTCDate()) +
        pad(d.getUTCHours()) +
        pad(d.getUTCMinutes()) +
        pad(d.getUTCSeconds()) +
        'Z'
    );
}

function encodePdfUtf16Text(str) {
    const text = String(str || '');
    const bytes = [0xfe, 0xff];
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        bytes.push((code >> 8) & 0xff, code & 0xff);
    }
    return PDFHexString.fromText(text);
}

function mapStdPageToPdfPage(stdPage, totalSourcePages, pageOffset = 0) {
    const off = Number.isFinite(pageOffset) ? Math.trunc(pageOffset) : 0;
    if (isSupported620Pdf(totalSourcePages)) {
        const extraFront = Math.max(0, totalSourcePages - 620);
        return clamp(extraFront + (stdPage <= 2 ? 2 : stdPage) + off, 1, totalSourcePages);
    }
    if (totalSourcePages === 604) {
        return clamp(stdPage + off, 1, 604);
    }
    if (totalSourcePages === 605) {
        return clamp(stdPage + 1 + off, 1, 605);
    }
    return clamp(stdPage + off, 1, Math.max(1, totalSourcePages));
}

function cumulativeWeight(surahIdx1, startAyah, endAyah) {
    const lens = QURAN_AYAH_CHAR_LENGTHS[surahIdx1 - 1];
    if (!lens || endAyah < startAyah) return 0;
    let sum = 0;
    for (let a = startAyah; a <= endAyah; a++) {
        sum += (lens[a - 1] || 15) + 12;
    }
    return sum;
}

/**
 * Estimates normalized full-page (xPercent, yPercent, boxWidthPercent, boxHeightPercent)
 * for a specific word inside the 604-page Madani Mushaf PDF.
 */
function computeWordPageLocation({
    surah,
    ayah,
    wordIdx = 0,
    totalWordsInAyah = 1,
    totalSourcePages = 620,
    pageOffset = 0,
}) {
    const s = clamp(Math.trunc(Number(surah) || 1), 1, 114);
    const maxA = QURAN_AYAH_CHAR_LENGTHS[s - 1].length;
    const a = clamp(Math.trunc(Number(ayah) || 1), 1, maxA);
    const stdPage = findStdPageForVerse(s, a);
    const pdfPage = mapStdPageToPdfPage(stdPage, totalSourcePages, pageOffset);

    const cov = getPageVerseCoverage620(stdPage);
    let yFrac = 0.5;
    let xFrac = 0.5;
    const borderL = MUSHAF_620_FRAME.borderLeftFrac + 0.025;
    const borderR = MUSHAF_620_FRAME.borderRightFrac - 0.025;
    const lineW = borderR - borderL;

    if (cov) {
        const seg = cov.segments.find(sg => sg.surah === s);
        if (seg) {
            const totalW = Math.max(1, cumulativeWeight(s, seg.firstAyah, seg.lastAyah));
            const beforeW = cumulativeWeight(s, seg.firstAyah, a - 1);
            const ayahW = Math.max(12, cumulativeWeight(s, a, a));
            const wordFrac = clamp((Number(wordIdx) + 0.5) / Math.max(1, Number(totalWordsInAyah) || 1), 0.05, 0.95);
            const exactW = beforeW + wordFrac * ayahW;

            yFrac = seg.textTopFrac + (exactW / totalW) * Math.max(0.05, seg.textBotFrac - seg.textTopFrac);

            const ayahChars = QURAN_AYAH_CHAR_LENGTHS[s - 1][a - 1] || 20;
            let charsBeforeOnSeg = 0;
            const lens = QURAN_AYAH_CHAR_LENGTHS[s - 1];
            for (let k = seg.firstAyah; k < a; k++) {
                charsBeforeOnSeg += (lens[k - 1] || 15) + 4;
            }
            const charOffset = charsBeforeOnSeg + wordFrac * ayahChars;
            const posOnLine = (charOffset % AVG_CHARS_PER_LINE) / AVG_CHARS_PER_LINE;
            xFrac = borderR - posOnLine * lineW;
        }
    }

    return {
        stdPage,
        pdfPage,
        xPercent: Number((clamp(xFrac, borderL, borderR) * 100).toFixed(2)),
        yPercent: Number((clamp(yFrac, 0.06, 0.94) * 100).toFixed(2)),
        boxWidthPercent: 6.5,
        boxHeightPercent: 2.8,
    };
}

function pagePercentToPdfRect({ xPercent, yPercent, boxWidthPercent = 6.5, boxHeightPercent = 2.8 }, cropBox, rotationAngle = 0) {
    const nx = clamp(Number(xPercent) / 100, 0.03, 0.97);
    const ny = clamp(Number(yPercent) / 100, 0.03, 0.97);
    const halfW = clamp((Number(boxWidthPercent) / 100) / 2, 0.015, 0.15);
    const halfH = clamp((Number(boxHeightPercent) / 100) / 2, 0.01, 0.06);

    const rot = ((Number(rotationAngle) || 0) % 360 + 360) % 360;
    let uCenter;
    let vFromBottom;
    if (rot === 90) {
        vFromBottom = nx;
        uCenter = ny;
    } else if (rot === 180) {
        uCenter = 1 - nx;
        vFromBottom = ny;
    } else if (rot === 270) {
        vFromBottom = 1 - nx;
        uCenter = 1 - ny;
    } else {
        uCenter = nx;
        vFromBottom = 1 - ny;
    }

    const cx = cropBox.x + uCenter * cropBox.width;
    const cy = cropBox.y + vFromBottom * cropBox.height;
    const rx = halfW * cropBox.width;
    const ry = halfH * cropBox.height;

    const x1 = cx - rx;
    const x2 = cx + rx;
    const y1 = cy - ry;
    const y2 = cy + ry;
    return [
        Number(x1.toFixed(2)),
        Number(y1.toFixed(2)),
        Number(x2.toFixed(2)),
        Number(y2.toFixed(2)),
    ];
}

function createTrackerHighlightAppearance(doc, rect) {
    const [x1, y1, x2, y2] = rect;
    const w = Math.max(4, x2 - x1);
    const h = Math.max(4, y2 - y1);
    const content = [
        'q',
        '/GS0 gs',
        '0.95 0.25 0.30 rg',
        `0 0 ${w.toFixed(2)} ${h.toFixed(2)} re f`,
        '0.88 0.16 0.22 RG',
        '1.2 w',
        `0 0 ${w.toFixed(2)} 1.4 re f`,
        'Q',
    ].join('\n');

    const gsDict = doc.context.obj({
        Type: PDFName.of('ExtGState'),
        ca: 0.32,
        CA: 0.75,
    });
    const resources = doc.context.obj({
        ExtGState: doc.context.obj({
            GS0: gsDict,
        }),
    });

    const streamDict = doc.context.obj({
        Type: PDFName.of('XObject'),
        Subtype: PDFName.of('Form'),
        FormType: 1,
        BBox: doc.context.obj([0, 0, Number(w.toFixed(2)), Number(h.toFixed(2))]),
        Resources: resources,
        Length: content.length,
    });
    return PDFRawStream.of(streamDict, Buffer.from(content, 'latin1'));
}

/**
 * Writes recitation mistake highlights into the student's PDF Mushaf without disturbing existing annotations.
 */
async function writeMistakesToPdf({ sourcePdfPath, mistakes = [], pageOffset = 0 }) {
    if (!sourcePdfPath || !fs.existsSync(sourcePdfPath)) {
        return { ok: false, written: 0, error: 'ملف مصحف الطالب غير موجود' };
    }
    const validMistakes = Array.isArray(mistakes) ? mistakes.filter(m => m && m.surah && m.ayah) : [];
    if (validMistakes.length === 0) {
        return { ok: true, written: 0, skipped: 0 };
    }

    const rawBytes = fs.readFileSync(sourcePdfPath);
    const doc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
    const totalSourcePages = doc.getPageCount();

    let written = 0;
    let skipped = 0;
    const existingKeysByPage = new Map();

    for (const mistake of validMistakes) {
        const loc = computeWordPageLocation({
            surah: mistake.surah,
            ayah: mistake.ayah,
            wordIdx: mistake.wordIdx || 0,
            totalWordsInAyah: mistake.totalWordsInAyah || 1,
            totalSourcePages,
            pageOffset,
        });
        if (loc.pdfPage < 1 || loc.pdfPage > totalSourcePages) {
            skipped++;
            continue;
        }

        const page = doc.getPage(loc.pdfPage - 1);
        const cropBox = typeof page.getCropBox === 'function'
            ? page.getCropBox()
            : { x: 0, y: 0, ...page.getSize() };
        const rotation = typeof page.getRotation === 'function' ? page.getRotation()?.angle || 0 : 0;
        const rect = pagePercentToPdfRect(loc, cropBox, rotation);

        if (!existingKeysByPage.has(loc.pdfPage)) {
            const existing = [];
            const annotsObj = page.node.lookup(PDFName.of('Annots'));
            if (annotsObj && typeof annotsObj.asArray === 'function') {
                for (const ref of annotsObj.asArray()) {
                    const obj = doc.context.lookup(ref);
                    if (!obj || typeof obj.get !== 'function') continue;
                    const tVal = obj.get(PDFName.of('T'));
                    const author = tVal && typeof tVal.decodeText === 'function' ? tVal.decodeText() : String(tVal || '');
                    if (!author.includes(TRACKER_ANNOT_AUTHOR)) continue;
                    const rArr = obj.get(PDFName.of('Rect'));
                    const items = rArr && typeof rArr.asArray === 'function' ? rArr.asArray() : null;
                    if (items && items.length >= 4) {
                        const nums = items.map(x => (typeof x?.asNumber === 'function' ? x.asNumber() : Number(x)));
                        if (nums.every(Number.isFinite)) existing.push(nums);
                    }
                }
            }
            existingKeysByPage.set(loc.pdfPage, existing);
        }

        const existingRects = existingKeysByPage.get(loc.pdfPage);
        const cx = (rect[0] + rect[2]) / 2;
        const cy = (rect[1] + rect[3]) / 2;
        const isDuplicate = existingRects.some(r => Math.hypot(((r[0] + r[2]) / 2) - cx, ((r[1] + r[3]) / 2) - cy) < 16);
        if (isDuplicate) {
            skipped++;
            continue;
        }
        existingRects.push(rect);

        const [x1, y1, x2, y2] = rect;
        const quadPoints = [x1, y2, x2, y2, x1, y1, x2, y1];
        const pdfDate = formatPdfDateUtc(mistake.timestampMs || Date.now());
        const noteText = mistake.expectedWord
            ? `خطأ تسميع (${mistake.surah}:${mistake.ayah}) — المتوقع: ${mistake.expectedWord}${mistake.heardText ? ` | المسموع: ${mistake.heardText}` : ''}`
            : `خطأ تسميع (${mistake.surah}:${mistake.ayah})`;

        const apStream = createTrackerHighlightAppearance(doc, rect);
        const apRef = doc.context.register(apStream);

        const annotDict = doc.context.obj({
            Type: PDFName.of('Annot'),
            Subtype: PDFName.of('Highlight'),
            Rect: doc.context.obj(rect),
            QuadPoints: doc.context.obj(quadPoints),
            C: doc.context.obj([0.96, 0.28, 0.32]),
            CA: 0.38,
            F: 4,
            T: PDFString.of(TRACKER_ANNOT_AUTHOR),
            NM: PDFString.of(`qac_trk_${Date.now()}_${written}`),
            Contents: encodePdfUtf16Text(noteText),
            CreationDate: PDFString.of(pdfDate),
            M: PDFString.of(pdfDate),
            AP: doc.context.obj({ N: apRef }),
        });

        const annotRef = doc.context.register(annotDict);
        let annotsArray = page.node.lookup(PDFName.of('Annots'));
        if (!annotsArray || typeof annotsArray.push !== 'function') {
            annotsArray = doc.context.obj([]);
            page.node.set(PDFName.of('Annots'), annotsArray);
        }
        annotsArray.push(annotRef);
        written++;
    }

    if (written === 0) {
        return { ok: true, written: 0, skipped };
    }

    const updatedBytes = await doc.save();
    const tmpPath = `${sourcePdfPath}.qac_tmp`;
    try {
        fs.writeFileSync(tmpPath, updatedBytes);
        fs.renameSync(tmpPath, sourcePdfPath);
        return { ok: true, written, skipped };
    } catch (err) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        try {
            fs.writeFileSync(sourcePdfPath, updatedBytes);
            return { ok: true, written, skipped };
        } catch (writeErr) {
            return {
                ok: false,
                written: 0,
                skipped,
                locked: writeErr?.code === 'EBUSY' || writeErr?.code === 'EPERM',
                error: writeErr?.message || err?.message || 'تعذّر حفظ التظليل في الملف',
            };
        }
    }
}

module.exports = {
    TRACKER_ANNOT_AUTHOR,
    computeWordPageLocation,
    pagePercentToPdfRect,
    writeMistakesToPdf,
};
