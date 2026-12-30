const { PDFDocument, PDFName, PDFArray, PDFDict, PDFRawStream, PDFString, PDFHexString } = require('pdf-lib');
const { mapStdPageToPdfPage } = require('./tracker-pdf-renderer');

const CUSTOM_ANNOT_AUTHOR = 'QuranAudioCorrector';

const TOOL_SPECS = {
    'white-box': {
        subtype: 'Square',
        rgb: [1, 1, 1],
        opacity: 1,
        borderWidth: 0,
        feathered: false,
        blendMultiply: false,
        label: 'مربع أبيض',
    },
    'yellow-marker': {
        subtype: 'Highlight',
        rgb: [1, 0.90, 0.18],
        opacity: 0.44,
        borderWidth: 0,
        feathered: true,
        blendMultiply: true,
        label: 'ماركر أصفر',
    },
    'blue-marker': {
        subtype: 'Highlight',
        rgb: [0.28, 0.66, 1.0],
        opacity: 0.40,
        borderWidth: 0,
        feathered: true,
        blendMultiply: true,
        label: 'ماركر أزرق',
    },
};

function clamp01(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, v));
}

function formatPdfDateUtc(ms = Date.now()) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

// Emit a PDF path for a rounded rectangle using cubic Bezier quarter-circles.
function roundedRectPathOps(x, y, w, h, radius) {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    if (r < 0.25) {
        return `${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`;
    }
    const k = 0.5522847498;
    const kr = r * k;
    const x2 = x + w;
    const y2 = y + h;
    const f = (n) => n.toFixed(2);
    return [
        `${f(x + r)} ${f(y)} m`,
        `${f(x2 - r)} ${f(y)} l`,
        `${f(x2 - r + kr)} ${f(y)} ${f(x2)} ${f(y + r - kr)} ${f(x2)} ${f(y + r)} c`,
        `${f(x2)} ${f(y2 - r)} l`,
        `${f(x2)} ${f(y2 - r + kr)} ${f(x2 - r + kr)} ${f(y2)} ${f(x2 - r)} ${f(y2)} c`,
        `${f(x + r)} ${f(y2)} l`,
        `${f(x + r - kr)} ${f(y2)} ${f(x)} ${f(y2 - r + kr)} ${f(x)} ${f(y2 - r)} c`,
        `${f(x)} ${f(y + r)} l`,
        `${f(x)} ${f(y + r - kr)} ${f(x + r - kr)} ${f(y)} ${f(x + r)} ${f(y)} c`,
        'h',
    ].join(' ');
}

function createAnnotationAppearance(doc, width, height, spec) {
    const w = Math.max(1, Number(width));
    const h = Math.max(1, Number(height));
    const [r, g, b] = spec.rgb;

    const extGStates = {};
    let contentLines;

    if (spec.feathered) {
        // Multi-layer concentric rounded rectangles simulate a smooth feathered PDF highlighter stroke
        // in both PDF.js and Xodo with Multiply blending so Quran text remains sharp and dark.
        const layers = 6;
        const maxInsetX = Math.min(w * 0.14, h * 0.42, 10);
        const maxInsetY = Math.min(h * 0.24, 6);
        const layerAlpha = 1 - Math.pow(1 - spec.opacity, 1 / layers);

        const gsEntries = {
            Type: PDFName.of('ExtGState'),
            ca: Number(layerAlpha.toFixed(4)),
            CA: Number(layerAlpha.toFixed(4)),
        };
        if (spec.blendMultiply) gsEntries.BM = PDFName.of('Multiply');
        extGStates.GS0 = doc.context.obj(gsEntries);

        contentLines = ['q', '/GS0 gs', `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`];
        for (let i = 0; i < layers; i++) {
            const t = i / (layers - 1);
            const ix = maxInsetX * t;
            const iy = maxInsetY * t;
            const lw = Math.max(1, w - ix * 2);
            const lh = Math.max(1, h - iy * 2);
            const rad = Math.min(lh * 0.46, lw * 0.18, 12);
            contentLines.push(`${roundedRectPathOps(ix, iy, lw, lh, rad)} f`);
        }
        contentLines.push('Q');
    } else {
        extGStates.GS0 = doc.context.obj({
            Type: PDFName.of('ExtGState'),
            ca: spec.opacity,
            CA: spec.opacity,
        });
        contentLines = [
            'q',
            '/GS0 gs',
            `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
            `0 0 ${w.toFixed(2)} ${h.toFixed(2)} re f`,
            'Q',
        ];
    }

    const content = contentLines.join('\n');
    const resources = doc.context.obj({
        ExtGState: doc.context.obj(extGStates),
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

function getPageVisibleBox(page) {
    try {
        const crop = page.getCropBox?.();
        if (crop && crop.width > 1 && crop.height > 1) return crop;
    } catch { /* ignore */ }
    const media = page.getMediaBox();
    return media || { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() };
}

/**
 * Adds user-drawn borderless white boxes and feathered yellow/blue highlights directly onto the PDF pages
 * as native PDF annotations compatible with both Xodo and PDF.js, without modifying
 * any existing annotations or bookmarks.
 */
async function addCustomAnnotationsToPdfBytes(pdfBytes, annotations = [], { pageOffset = 0 } = {}) {
    if (!Array.isArray(annotations) || annotations.length === 0) {
        return { ok: true, written: 0, updatedBytes: null };
    }

    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const totalPages = doc.getPageCount();
    if (totalPages < 1) {
        return { ok: false, reason: 'EMPTY_PDF', written: 0 };
    }

    const nowMs = Date.now();
    const pdfDate = formatPdfDateUtc(nowMs);
    let written = 0;

    for (const raw of annotations) {
        if (!raw || typeof raw !== 'object') continue;
        const spec = TOOL_SPECS[raw.tool];
        if (!spec) continue;

        const stdPage = Math.max(1, Math.min(604, Math.trunc(Number(raw.stdPage) || 1)));
        const pdfPage = mapStdPageToPdfPage(stdPage, totalPages, pageOffset);
        const pageIndex = Math.max(0, Math.min(totalPages - 1, pdfPage - 1));
        const page = doc.getPage(pageIndex);
        const box = getPageVisibleBox(page);

        const nx1 = Math.min(clamp01(raw.nx1), clamp01(raw.nx2));
        const nx2 = Math.max(clamp01(raw.nx1), clamp01(raw.nx2));
        const ny1 = Math.min(clamp01(raw.ny1), clamp01(raw.ny2));
        const ny2 = Math.max(clamp01(raw.ny1), clamp01(raw.ny2));

        if (nx2 - nx1 < 0.004 || ny2 - ny1 < 0.003) continue;

        const x1 = Number((box.x + nx1 * box.width).toFixed(2));
        const x2 = Number((box.x + nx2 * box.width).toFixed(2));
        const y2 = Number((box.y + (1 - ny1) * box.height).toFixed(2));
        const y1 = Number((box.y + (1 - ny2) * box.height).toFixed(2));
        const rect = [x1, y1, x2, y2];

        const apStream = createAnnotationAppearance(doc, x2 - x1, y2 - y1, spec);
        const apRef = doc.context.register(apStream);

        const annotEntries = {
            Type: PDFName.of('Annot'),
            Subtype: PDFName.of(spec.subtype),
            Rect: doc.context.obj(rect),
            C: doc.context.obj(spec.rgb),
            Border: doc.context.obj([0, 0, 0]),
            CA: spec.opacity,
            F: 4,
            T: PDFString.of(CUSTOM_ANNOT_AUTHOR),
            NM: PDFString.of(`qac_draw_${nowMs}_${written}`),
            Contents: PDFHexString.fromText(spec.label),
            CreationDate: PDFString.of(pdfDate),
            M: PDFString.of(pdfDate),
            AP: doc.context.obj({ N: apRef }),
        };

        if (spec.subtype === 'Square') {
            annotEntries.IC = doc.context.obj(spec.rgb);
            annotEntries.BS = doc.context.obj({ W: 0 });
        } else if (spec.subtype === 'Highlight') {
            annotEntries.QuadPoints = doc.context.obj([x1, y2, x2, y2, x1, y1, x2, y1]);
        }

        const annotRef = doc.context.register(doc.context.obj(annotEntries));
        let annotsArray = page.node.lookup(PDFName.of('Annots'));
        if (!annotsArray || typeof annotsArray.push !== 'function') {
            annotsArray = doc.context.obj([]);
            page.node.set(PDFName.of('Annots'), annotsArray);
        }
        annotsArray.push(annotRef);
        written++;
    }

    if (written === 0) {
        return { ok: true, written: 0, updatedBytes: null };
    }

    const updatedBytes = await doc.save();
    return {
        ok: true,
        written,
        updatedBytes,
        totalPdfPages: totalPages,
    };
}

const NON_EDITABLE_SUBTYPES = new Set(['/Link', '/Widget', '/Popup']);

function decodePdfTextField(obj, context) {
    if (!obj) return '';
    const resolved = context.lookup(obj);
    if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
        try { return String(resolved.decodeText() || ''); } catch { return ''; }
    }
    return '';
}

async function listPageAnnotationsFromPdfBytes(pdfBytes, stdPage, { pageOffset = 0 } = {}) {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const totalPages = doc.getPageCount();
    if (totalPages < 1) {
        return { ok: false, reason: 'EMPTY_PDF', annotations: [] };
    }
    const cleanStd = Math.max(1, Math.min(604, Math.trunc(Number(stdPage) || 1)));
    const pdfPage = mapStdPageToPdfPage(cleanStd, totalPages, pageOffset);
    const pageIndex = Math.max(0, Math.min(totalPages - 1, pdfPage - 1));
    const page = doc.getPage(pageIndex);
    const box = getPageVisibleBox(page);
    const annotsArray = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annotsArray) {
        return { ok: true, stdPage: cleanStd, pdfPage, annotations: [] };
    }

    const items = [];
    const bw = Math.max(1, box.width);
    const bh = Math.max(1, box.height);
    for (let i = 0; i < annotsArray.size(); i++) {
        const dict = doc.context.lookupMaybe(annotsArray.get(i), PDFDict);
        if (!dict) continue;
        const subtypeObj = dict.get(PDFName.of('Subtype'));
        const subtype = subtypeObj ? String(doc.context.lookup(subtypeObj) || subtypeObj) : '';
        if (!subtype || NON_EDITABLE_SUBTYPES.has(subtype)) continue;

        const rectArr = dict.lookupMaybe(PDFName.of('Rect'), PDFArray);
        if (!rectArr || rectArr.size() < 4) continue;
        const nums = [0, 1, 2, 3].map((k) => {
            const v = doc.context.lookup(rectArr.get(k));
            return v && typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
        });
        if (nums.some((n) => !Number.isFinite(n))) continue;

        let rx1 = Math.min(nums[0], nums[2]);
        let rx2 = Math.max(nums[0], nums[2]);
        let ry1 = Math.min(nums[1], nums[3]);
        let ry2 = Math.max(nums[1], nums[3]);

        // Xodo horizontal/vertical Ink & Line strokes often store a zero-height (or zero-width) Rect
        // while their visible thickness comes from /BS /W (stroke width) or /AP BBox.
        let strokePad = 0;
        const bsDict = dict.lookupMaybe(PDFName.of('BS'), PDFDict);
        if (bsDict) {
            const wObj = bsDict.get(PDFName.of('W'));
            const wVal = wObj ? doc.context.lookup(wObj) : null;
            const wNum = wVal && typeof wVal.asNumber === 'function' ? wVal.asNumber() : Number(wVal);
            if (Number.isFinite(wNum) && wNum > 0) strokePad = wNum / 2;
        }
        const minPad = (subtype === '/Ink' || subtype === '/Line' || subtype === '/PolyLine')
            ? Math.max(strokePad, 8)
            : strokePad;
        if (ry2 - ry1 < minPad * 2) {
            const midY = (ry1 + ry2) / 2;
            ry1 = midY - Math.max(minPad, 6);
            ry2 = midY + Math.max(minPad, 6);
        }
        if (rx2 - rx1 < minPad * 2) {
            const midX = (rx1 + rx2) / 2;
            rx1 = midX - Math.max(minPad, 6);
            rx2 = midX + Math.max(minPad, 6);
        }

        const nx1 = clamp01((rx1 - box.x) / bw);
        const nx2 = clamp01((rx2 - box.x) / bw);
        const ny1 = clamp01(1 - (ry2 - box.y) / bh);
        const ny2 = clamp01(1 - (ry1 - box.y) / bh);
        if (nx2 - nx1 < 0.002 && ny2 - ny1 < 0.002) continue;

        items.push({
            stdPage: cleanStd,
            annotIndex: i,
            subtype,
            nm: decodePdfTextField(dict.get(PDFName.of('NM')), doc.context),
            nx1: Number(nx1.toFixed(5)),
            ny1: Number(ny1.toFixed(5)),
            nx2: Number(nx2.toFixed(5)),
            ny2: Number(ny2.toFixed(5)),
        });
    }

    return { ok: true, stdPage: cleanStd, pdfPage, annotations: items };
}

async function deleteAnnotationsFromPdfBytes(pdfBytes, deletions = [], { pageOffset = 0 } = {}) {
    if (!Array.isArray(deletions) || deletions.length === 0) {
        return { ok: true, deleted: 0, updatedBytes: null };
    }

    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const totalPages = doc.getPageCount();
    if (totalPages < 1) {
        return { ok: false, reason: 'EMPTY_PDF', deleted: 0 };
    }

    const byPage = new Map();
    for (const del of deletions) {
        if (!del || typeof del !== 'object') continue;
        const cleanStd = Math.max(1, Math.min(604, Math.trunc(Number(del.stdPage) || 1)));
        const pdfPage = mapStdPageToPdfPage(cleanStd, totalPages, pageOffset);
        const pageIndex = Math.max(0, Math.min(totalPages - 1, pdfPage - 1));
        if (!byPage.has(pageIndex)) byPage.set(pageIndex, []);
        byPage.get(pageIndex).push(del);
    }

    let deleted = 0;
    for (const [pageIndex, pageDels] of byPage.entries()) {
        const page = doc.getPage(pageIndex);
        const annotsArray = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
        if (!annotsArray) continue;

        const indicesToRemove = new Set();
        for (const del of pageDels) {
            const wantNm = String(del.nm || '').trim();
            const wantSubtype = String(del.subtype || '').trim();
            const wantIdx = Number.isInteger(Number(del.annotIndex)) ? Math.trunc(Number(del.annotIndex)) : -1;

            let matchedIdx = -1;
            if (wantNm) {
                for (let i = 0; i < annotsArray.size(); i++) {
                    if (indicesToRemove.has(i)) continue;
                    const dict = doc.context.lookupMaybe(annotsArray.get(i), PDFDict);
                    if (!dict) continue;
                    if (decodePdfTextField(dict.get(PDFName.of('NM')), doc.context) === wantNm) {
                        matchedIdx = i;
                        break;
                    }
                }
            }
            if (matchedIdx < 0 && wantIdx >= 0 && wantIdx < annotsArray.size() && !indicesToRemove.has(wantIdx)) {
                const dict = doc.context.lookupMaybe(annotsArray.get(wantIdx), PDFDict);
                if (dict) {
                    const stObj = dict.get(PDFName.of('Subtype'));
                    const stStr = stObj ? String(doc.context.lookup(stObj) || stObj) : '';
                    if (!wantSubtype || stStr === wantSubtype) {
                        matchedIdx = wantIdx;
                    }
                }
            }
            if (matchedIdx < 0 && Number.isFinite(Number(del.nx1)) && Number.isFinite(Number(del.ny1))) {
                const box = getPageVisibleBox(page);
                const bw = Math.max(1, box.width);
                const bh = Math.max(1, box.height);
                for (let i = 0; i < annotsArray.size(); i++) {
                    if (indicesToRemove.has(i)) continue;
                    const dict = doc.context.lookupMaybe(annotsArray.get(i), PDFDict);
                    if (!dict) continue;
                    const stObj = dict.get(PDFName.of('Subtype'));
                    const stStr = stObj ? String(doc.context.lookup(stObj) || stObj) : '';
                    if (wantSubtype && stStr !== wantSubtype) continue;
                    const rectArr = dict.lookupMaybe(PDFName.of('Rect'), PDFArray);
                    if (!rectArr || rectArr.size() < 4) continue;
                    const nums = [0, 1, 2, 3].map((k) => {
                        const v = doc.context.lookup(rectArr.get(k));
                        return v && typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
                    });
                    if (nums.some((n) => !Number.isFinite(n))) continue;
                    const nx1 = clamp01((Math.min(nums[0], nums[2]) - box.x) / bw);
                    const nx2 = clamp01((Math.max(nums[0], nums[2]) - box.x) / bw);
                    const ny1 = clamp01(1 - (Math.max(nums[1], nums[3]) - box.y) / bh);
                    const ny2 = clamp01(1 - (Math.min(nums[1], nums[3]) - box.y) / bh);
                    if (
                        Math.abs(nx1 - Number(del.nx1)) <= 0.015 &&
                        Math.abs(ny1 - Number(del.ny1)) <= 0.015 &&
                        Math.abs(nx2 - Number(del.nx2)) <= 0.015 &&
                        Math.abs(ny2 - Number(del.ny2)) <= 0.015
                    ) {
                        matchedIdx = i;
                        break;
                    }
                }
            }
            if (matchedIdx >= 0) {
                indicesToRemove.add(matchedIdx);
            }
        }

        const sortedDesc = [...indicesToRemove].sort((a, b) => b - a);
        for (const idx of sortedDesc) {
            annotsArray.remove(idx);
            deleted++;
        }
    }

    if (deleted === 0) {
        return { ok: true, deleted: 0, updatedBytes: null };
    }

    const updatedBytes = await doc.save();
    return { ok: true, deleted, updatedBytes, totalPdfPages: totalPages };
}

module.exports = {
    TOOL_SPECS,
    addCustomAnnotationsToPdfBytes,
    listPageAnnotationsFromPdfBytes,
    deleteAnnotationsFromPdfBytes,
};
