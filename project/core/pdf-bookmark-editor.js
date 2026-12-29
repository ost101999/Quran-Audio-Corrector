const fs = require('node:fs');
const { PDFDocument, PDFDict, PDFName, PDFNull, PDFString, PDFHexString } = require('pdf-lib');
const { mapStdPageToPdfPage } = require('./tracker-pdf-renderer');

function decodeOutlineTitle(nodeDict, context) {
    if (!nodeDict) return '';
    const raw = nodeDict.get(PDFName.of('Title'));
    if (!raw) return '';
    const resolved = context.lookup(raw);
    if (resolved instanceof PDFString || resolved instanceof PDFHexString) {
        try {
            return String(resolved.decodeText() || '');
        } catch {
            return String(resolved.asString?.() || '');
        }
    }
    return '';
}

function collectOutlineNodes(doc) {
    const context = doc.context;
    const outlines = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
    if (!outlines) return [];

    const nodes = [];
    const visited = new Set();

    const walkList = (firstRef, depth) => {
        let curRef = firstRef;
        while (curRef) {
            const key = typeof curRef.toString === 'function' ? curRef.toString() : null;
            if (key && visited.has(key)) break;
            if (key) visited.add(key);

            const dict = context.lookupMaybe(curRef, PDFDict);
            if (!dict) break;

            nodes.push({
                index: nodes.length,
                ref: curRef,
                dict,
                title: decodeOutlineTitle(dict, context),
                depth,
            });

            const childFirst = dict.get(PDFName.of('First'));
            if (childFirst) {
                walkList(childFirst, depth + 1);
            }

            curRef = dict.get(PDFName.of('Next'));
        }
    };

    const rootFirst = outlines.get(PDFName.of('First'));
    if (rootFirst) {
        walkList(rootFirst, 0);
    }

    return nodes;
}

function normalizeTitleForMatch(value) {
    return String(value || '')
        .replace(/[\u200e\u200f\u061c\u200b\u200c\u200d\ufeff]/g, '')
        .trim();
}

function resolveTargetNode(nodes, { outlineIndex, expectedTitle }) {
    if (!Array.isArray(nodes) || nodes.length === 0) return null;

    const hasExpected = expectedTitle !== undefined && expectedTitle !== null;
    const normExpected = hasExpected ? normalizeTitleForMatch(expectedTitle) : '';
    const idx = Number.isInteger(Number(outlineIndex)) ? Math.trunc(Number(outlineIndex)) : -1;

    if (idx >= 0 && idx < nodes.length) {
        const candidate = nodes[idx];
        if (!hasExpected || normalizeTitleForMatch(candidate.title) === normExpected) {
            return candidate;
        }
    }

    if (hasExpected) {
        const matches = nodes.filter((n) => normalizeTitleForMatch(n.title) === normExpected);
        if (matches.length === 1) return matches[0];
        if (matches.length > 1 && idx >= 0) {
            matches.sort((a, b) => Math.abs(a.index - idx) - Math.abs(b.index - idx));
            return matches[0];
        }
    }

    return null;
}

function applyNodeDestination(doc, nodeDict, targetPageIndex) {
    const context = doc.context;
    const targetPageRef = doc.getPage(targetPageIndex).ref;
    const destArray = context.obj([targetPageRef, PDFName.of('XYZ'), PDFNull, PDFNull, PDFNull]);

    const actionDict = nodeDict.lookupMaybe(PDFName.of('A'), PDFDict);
    if (actionDict) {
        const sVal = actionDict.get(PDFName.of('S'));
        const actionType = sVal ? context.lookup(sVal) : null;
        if (!actionType || String(actionType) === '/GoTo') {
            actionDict.set(PDFName.of('S'), PDFName.of('GoTo'));
            actionDict.set(PDFName.of('D'), destArray);
            if (nodeDict.has(PDFName.of('Dest'))) {
                nodeDict.delete(PDFName.of('Dest'));
            }
            return;
        }
    }

    if (nodeDict.has(PDFName.of('Dest'))) {
        nodeDict.set(PDFName.of('Dest'), destArray);
        return;
    }

    // Match Xodo's own GoTo action convention when the node previously had no destination.
    const newAction = context.obj({
        S: PDFName.of('GoTo'),
        D: destArray,
    });
    nodeDict.set(PDFName.of('A'), newAction);
}

function toArabicIndicDigits(value) {
    return String(value).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);
}

function renameDefaultPageTitle(oldTitle, newPdfPage, newStdPage = newPdfPage) {
    const raw = String(oldTitle ?? '')
        .replace(/[\u200e\u200f\u061c\u200b\u200c\u200d\ufeff]/g, '')
        .replace(/\u00a0/g, ' ');
    const pageNum = Math.max(1, Math.trunc(Number(newPdfPage) || Number(newStdPage) || 1));

    const asciiPatterns = [
        /^(\s*page\s*)(\d+)(\s*)$/i,
        /^(\s*p\.?\s*)(\d+)(\s*)$/i,
    ];
    for (const re of asciiPatterns) {
        const m = re.exec(raw);
        if (m) {
            return { changed: true, title: `${m[1]}${pageNum}${m[3]}` };
        }
    }

    const arPatterns = [
        /^(\s*صفحة\s*)([\d٠-٩]+)(\s*)$/,
        /^(\s*ص\.?\s*)([\d٠-٩]+)(\s*)$/,
    ];
    for (const re of arPatterns) {
        const m = re.exec(raw);
        if (m) {
            const usesArabicIndic = /[٠-٩]/.test(m[2]);
            const formatted = usesArabicIndic ? toArabicIndicDigits(pageNum) : String(pageNum);
            return { changed: true, title: `${m[1]}${formatted}${m[3]}` };
        }
    }

    return { changed: false, title: String(oldTitle ?? '') };
}

function applyNodeTitle(nodeDict, newTitle) {
    const str = String(newTitle ?? '');
    const isAscii = /^[\x00-\x7F]*$/.test(str);
    nodeDict.set(
        PDFName.of('Title'),
        isAscii ? PDFString.of(str) : PDFHexString.fromText(str)
    );
}

async function updateBookmarkTargetInPdfBytes(pdfBytes, {
    outlineIndex,
    expectedTitle,
    targetStdPage,
    newTitle,
    pageOffset = 0,
} = {}) {
    const hasTargetPage = targetStdPage !== undefined && targetStdPage !== null && Number.isFinite(Number(targetStdPage));
    const hasExplicitTitle = typeof newTitle === 'string';
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const totalPages = doc.getPageCount();
    if (totalPages < 1) {
        return { ok: false, reason: 'EMPTY_PDF' };
    }

    const nodes = collectOutlineNodes(doc);
    if (nodes.length === 0) {
        return { ok: false, reason: 'NO_OUTLINES' };
    }

    const matched = resolveTargetNode(nodes, { outlineIndex, expectedTitle });
    if (!matched) {
        return { ok: false, reason: 'BOOKMARK_NOT_FOUND' };
    }

    let stdPage = null;
    let targetPdfPage = null;
    if (hasTargetPage) {
        stdPage = Math.max(1, Math.min(604, Math.trunc(Number(targetStdPage) || 1)));
        targetPdfPage = mapStdPageToPdfPage(stdPage, totalPages, pageOffset);
        const targetPageIndex = Math.max(0, Math.min(totalPages - 1, targetPdfPage - 1));
        applyNodeDestination(doc, matched.dict, targetPageIndex);
    }

    let finalTitle = matched.title;
    let titleChanged = false;
    if (hasExplicitTitle) {
        const trimmedTitle = newTitle.trim();
        if (trimmedTitle !== matched.title) {
            applyNodeTitle(matched.dict, trimmedTitle);
            finalTitle = trimmedTitle;
            titleChanged = true;
        }
    } else if (hasTargetPage && targetPdfPage !== null) {
        const auto = renameDefaultPageTitle(matched.title, targetPdfPage, stdPage);
        if (auto.changed && auto.title !== matched.title) {
            applyNodeTitle(matched.dict, auto.title);
            finalTitle = auto.title;
            titleChanged = true;
        }
    }

    const updatedBytes = await doc.save();
    return {
        ok: true,
        updatedBytes,
        outlineIndex: matched.index,
        title: finalTitle,
        titleChanged,
        pdfPage: targetPdfPage,
        stdPage,
        totalPdfPages: totalPages,
    };
}

function isFileLockError(err) {
    const code = String(err?.code || '').toUpperCase();
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ETXTBSY';
}

function sleepSync(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        // brief synchronous wait between file replace retries
    }
}

function safeUnlink(p) {
    if (!p) return;
    try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch { /* ignore */ }
}

function writeFileAtomicallyWithRetry(filePath, bytes, { retries = 4, delayMs = 250 } = {}) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length === 0) {
        throw new Error('EMPTY_OUTPUT_BYTES');
    }

    const stamp = `${process.pid}_${Date.now()}`;
    const tmpPath = `${filePath}.bm_tmp_${stamp}`;
    const bakPath = `${filePath}.bm_bak_${stamp}`;
    let backupCreated = false;
    let lastErr = null;

    try {
        fs.writeFileSync(tmpPath, buf);
        const tmpStat = fs.statSync(tmpPath);
        if (tmpStat.size !== buf.length) {
            throw new Error('TEMP_WRITE_SIZE_MISMATCH');
        }

        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                if (!backupCreated && fs.existsSync(filePath)) {
                    fs.copyFileSync(filePath, bakPath);
                    backupCreated = true;
                }
                try {
                    fs.renameSync(tmpPath, filePath);
                } catch (renameErr) {
                    // On Windows / Google Drive virtual drives, rename over an existing file may fail;
                    // overwrite cleanly with copyFileSync from the verified temp file.
                    if (isFileLockError(renameErr) || String(renameErr?.code || '').toUpperCase() === 'EXDEV') {
                        fs.copyFileSync(tmpPath, filePath);
                    } else {
                        throw renameErr;
                    }
                }
                const finalStat = fs.statSync(filePath);
                if (finalStat.size !== buf.length) {
                    throw new Error('FINAL_WRITE_SIZE_MISMATCH');
                }
                return { ok: true, mtimeMs: Math.trunc(finalStat.mtimeMs), size: finalStat.size };
            } catch (err) {
                lastErr = err;
                if (backupCreated) {
                    try {
                        const curExists = fs.existsSync(filePath);
                        const curSize = curExists ? fs.statSync(filePath).size : 0;
                        if (!curExists || curSize === 0) {
                            fs.copyFileSync(bakPath, filePath);
                        }
                    } catch { /* ignore */ }
                }
                if (!isFileLockError(err) || attempt === retries) {
                    throw err;
                }
                sleepSync(delayMs);
            }
        }
        throw lastErr || new Error('WRITE_FAILED');
    } finally {
        safeUnlink(tmpPath);
        safeUnlink(bakPath);
    }
}

module.exports = {
    collectOutlineNodes,
    renameDefaultPageTitle,
    updateBookmarkTargetInPdfBytes,
    writeFileAtomicallyWithRetry,
    isFileLockError,
};
