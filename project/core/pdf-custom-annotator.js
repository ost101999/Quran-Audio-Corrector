const { PDFDocument, PDFName, PDFRawStream, PDFString, PDFHexString } = require('pdf-lib');
const { mapStdPageToPdfPage } = require('./tracker-pdf-renderer');

const CUSTOM_ANNOT_AUTHOR = 'QuranAudioCorrector';

const TOOL_SPECS = {
    'white-box': {
        subtype: 'Square',
        rgb: [1, 1, 1],
        opacity: 1,
        borderWidth: 0,
        blendMultiply: false,
        label: 'مربع أبيض',
    },
    'yellow-marker': {
        subtype: 'Highlight',
        rgb: [1, 0.90, 0.20],
        opacity: 0.45,
        borderWidth: 0,
        blendMultiply: true,
        label: 'ماركر أصفر',
    },
    'blue-marker': {
        subtype: 'Highlight',
        rgb: [0.30, 0.67, 1.0],
        opacity: 0.40,
        borderWidth: 0,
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

function createAnnotationAppearance(doc, width, height, spec) {
    const w = Math.max(1, Number(width));
    const h = Math.max(1, Number(height));
    const [r, g, b] = spec.rgb;
    const content = [
        'q',
        '/GS0 gs',
        `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
        `0 0 ${w.toFixed(2)} ${h.toFixed(2)} re f`,
        'Q',
    ].join('\n');

    const gsEntries = {
        Type: PDFName.of('ExtGState'),
        ca: spec.opacity,
        CA: spec.opacity,
    };
    if (spec.blendMultiply) {
        gsEntries.BM = PDFName.of('Multiply');
    }

    const resources = doc.context.obj({
        ExtGState: doc.context.obj({
            GS0: doc.context.obj(gsEntries),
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

function getPageVisibleBox(page) {
    try {
        const crop = page.getCropBox?.();
        if (crop && crop.width > 1 && crop.height > 1) return crop;
    } catch { /* ignore */ }
    const media = page.getMediaBox();
    return media || { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() };
}

/**
 * Adds user-drawn white boxes and yellow/blue highlights directly onto the PDF pages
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
            annotEntries.BS = doc.context.obj({ W: spec.borderWidth });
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

module.exports = {
    TOOL_SPECS,
    addCustomAnnotationsToPdfBytes,
};
