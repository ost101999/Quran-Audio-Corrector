const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isSupported620Pdf } = require('./mushaf-crop-data');
const { resolveLatestPdfCopyForReading } = require('./session-store');

const DEFAULT_SCALE = 3.0;
const MAX_CACHE = 10;

function clamp(n, lo, hi) {
    return Math.max(lo, Math.min(hi, n));
}

function mapStdPageToPdfPage(stdPage, totalSourcePages, pageOffset = 0) {
    const p = clamp(Math.trunc(Number(stdPage) || 1), 1, 604);
    const total = Math.max(1, Math.trunc(Number(totalSourcePages) || 604));
    const off = Number.isFinite(Number(pageOffset)) ? Math.trunc(Number(pageOffset)) : 0;

    if (isSupported620Pdf(total)) {
        const extraFront = Math.max(0, total - 620);
        return clamp(extraFront + (p <= 2 ? 2 : p) + off, 1, total);
    }
    if (total === 604) {
        return clamp(p + off, 1, 604);
    }
    if (total === 605) {
        return clamp(p + 1 + off, 1, 605);
    }
    return clamp(p + off, 1, total);
}

function mapPdfPageToStdPage(pdfPage, totalSourcePages, pageOffset = 0) {
    const total = Math.max(1, Math.trunc(Number(totalSourcePages) || 604));
    const p = clamp(Math.trunc(Number(pdfPage) || 1), 1, total);
    const off = Number.isFinite(Number(pageOffset)) ? Math.trunc(Number(pageOffset)) : 0;

    if (isSupported620Pdf(total)) {
        const extraFront = Math.max(0, total - 620);
        return clamp(p - extraFront - off, 1, 604);
    }
    if (total === 605) {
        return clamp(p - 1 - off, 1, 604);
    }
    return clamp(p - off, 1, 604);
}

function createTrackerPdfRenderer({ BrowserWindow, baseDir = path.join(__dirname, '..') } = {}) {
    let offscreenWin = null;
    let initPromise = null;
    let disposed = false;

    const lruCache = new Map();
    const fileSignatures = new Map(); // readablePath -> `${mtimeMs}|${size}`
    const pendingJobs = new Map(); // cacheKey -> Promise
    const queue = [];
    let draining = false;

    const resolvedPdfJs = require.resolve('pdfjs-dist/legacy/build/pdf.mjs').replace('app.asar', 'app.asar.unpacked');
    const resolvedWorker = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs').replace('app.asar', 'app.asar.unpacked');
    const helperHtmlPath = path.join(baseDir, 'core', 'pdf-render-helper.html').replace('app.asar', 'app.asar.unpacked');

    const touchCache = (key, value) => {
        if (lruCache.has(key)) lruCache.delete(key);
        lruCache.set(key, value);
        while (lruCache.size > MAX_CACHE) {
            const oldestKey = lruCache.keys().next().value;
            lruCache.delete(oldestKey);
        }
    };

    const evictFileCache = (readablePath) => {
        const prefix = `${readablePath}|`;
        for (const k of [...lruCache.keys()]) {
            if (k.startsWith(prefix)) lruCache.delete(k);
        }
    };

    const getPdfFreshness = (sourcePdfPath) => {
        if (!sourcePdfPath) return { ok: false, reason: 'NO_PDF' };
        try {
            const readablePath = resolveLatestPdfCopyForReading(sourcePdfPath);
            if (!readablePath || !fs.existsSync(readablePath)) {
                return { ok: false, reason: 'NOT_FOUND' };
            }
            const st = fs.statSync(readablePath);
            return {
                ok: true,
                readablePath,
                mtimeMs: Math.trunc(st.mtimeMs),
                size: st.size,
            };
        } catch (err) {
            return { ok: false, reason: err?.message || 'STAT_FAILED' };
        }
    };

    const resetOffscreenWindow = () => {
        if (offscreenWin && !offscreenWin.isDestroyed()) {
            try { offscreenWin.destroy(); } catch { /* ignore */ }
        }
        offscreenWin = null;
        initPromise = null;
    };

    const ensureOffscreenReady = async () => {
        if (disposed) throw new Error('Renderer disposed');
        if (!BrowserWindow) throw new Error('BrowserWindow is required');
        if (offscreenWin && !offscreenWin.isDestroyed() && initPromise) {
            await initPromise;
            return offscreenWin;
        }

        const win = new BrowserWindow({
            width: 1100,
            height: 1500,
            show: false,
            webPreferences: {
                offscreen: true,
                nodeIntegration: true,
                contextIsolation: false,
            },
        });
        offscreenWin = win;
        win.on('closed', () => {
            if (offscreenWin === win) {
                offscreenWin = null;
                initPromise = null;
            }
        });

        initPromise = (async () => {
            if (fs.existsSync(helperHtmlPath)) {
                await win.loadFile(helperHtmlPath);
            } else {
                await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!DOCTYPE html><html><body></body></html>'));
            }
            const moduleUrl = pathToFileURL(resolvedPdfJs).href;
            const workerUrl = pathToFileURL(resolvedWorker).href;
            await win.webContents.executeJavaScript(`
                (async () => {
                    if (!window.__trackerPdfInit) {
                        const pdfjsLib = await import(${JSON.stringify(moduleUrl)});
                        pdfjsLib.GlobalWorkerOptions.workerSrc = ${JSON.stringify(workerUrl)};
                        window.__trackerPdfInit = {
                            pdfjsLib,
                            fs: require('node:fs'),
                            state: null,
                        };
                    }
                    return true;
                })()
            `, true);
        })();

        try {
            await initPromise;
        } catch (err) {
            resetOffscreenWindow();
            throw err;
        }
        return win;
    };

    const runRenderInWindow = async ({ readablePath, mtimeMs, size, stdPage, scale, pageOffset, hiddenAnnotRects = [] }) => {
        const win = await ensureOffscreenReady();
        const cleanHidden = Array.isArray(hiddenAnnotRects)
            ? hiddenAnnotRects
                .filter(r => r && Number.isFinite(Number(r.nx1)) && Number.isFinite(Number(r.ny1)) && Number.isFinite(Number(r.nx2)) && Number.isFinite(Number(r.ny2)))
                .map(r => ({
                    nx1: clamp(Number(r.nx1), 0, 1),
                    ny1: clamp(Number(r.ny1), 0, 1),
                    nx2: clamp(Number(r.nx2), 0, 1),
                    ny2: clamp(Number(r.ny2), 0, 1),
                }))
            : [];
        const payload = {
            readablePath,
            mtimeMs,
            size,
            stdPage: clamp(Math.trunc(Number(stdPage) || 1), 1, 604),
            scale: Number(scale) || DEFAULT_SCALE,
            pageOffset: Number.isFinite(Number(pageOffset)) ? Math.trunc(Number(pageOffset)) : 0,
            hiddenAnnotRects: cleanHidden,
        };

        return win.webContents.executeJavaScript(`
            (async () => {
                const { pdfjsLib, fs } = window.__trackerPdfInit;
                const req = ${JSON.stringify(payload)};
                let st = window.__trackerPdfInit.state;
                if (!st || st.path !== req.readablePath || st.mtimeMs !== req.mtimeMs || st.size !== req.size) {
                    if (st && st.doc) {
                        try { await st.doc.destroy(); } catch {}
                    }
                    const buf = fs.readFileSync(req.readablePath);
                    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                    const doc = await pdfjsLib.getDocument({ data: bytes, verbosity: 0, disableWorker: true }).promise;
                    st = { path: req.readablePath, mtimeMs: req.mtimeMs, size: req.size, doc, numPages: doc.numPages };
                    window.__trackerPdfInit.state = st;
                }

                const total = Math.max(1, st.numPages || 604);
                const is620 = total >= 618 && total <= 625;
                let pdfPage = req.stdPage + req.pageOffset;
                if (is620) {
                    const extraFront = Math.max(0, total - 620);
                    pdfPage = extraFront + (req.stdPage <= 2 ? 2 : req.stdPage) + req.pageOffset;
                } else if (total === 605) {
                    pdfPage = req.stdPage + 1 + req.pageOffset;
                }
                pdfPage = Math.max(1, Math.min(total, pdfPage));

                const page = await st.doc.getPage(pdfPage);
                let layoutKind = 'mushaf604';
                if (is620) {
                    const baseVp = page.getViewport({ scale: 1 });
                    if (Math.abs((baseVp.width / Math.max(1, baseVp.height)) - 0.662934) <= 0.035) {
                        layoutKind = 'mushaf620';
                    }
                }

                const viewport = page.getViewport({ scale: req.scale });
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(viewport.width));
                canvas.height = Math.max(1, Math.round(viewport.height));
                const ctx = canvas.getContext('2d', { alpha: false });
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);

                try {
                    await page.render({ canvasContext: ctx, viewport, annotationMode: 2 }).promise;
                    if (Array.isArray(req.hiddenAnnotRects) && req.hiddenAnnotRects.length > 0) {
                        const cleanCanvas = document.createElement('canvas');
                        cleanCanvas.width = canvas.width;
                        cleanCanvas.height = canvas.height;
                        const cleanCtx = cleanCanvas.getContext('2d', { alpha: false });
                        cleanCtx.fillStyle = '#ffffff';
                        cleanCtx.fillRect(0, 0, cleanCanvas.width, cleanCanvas.height);
                        await page.render({ canvasContext: cleanCtx, viewport, annotationMode: 0 }).promise;
                        const padPx = Math.max(3, Math.round(req.scale * 2));
                        for (const r of req.hiddenAnnotRects) {
                            const sx = Math.max(0, Math.floor(r.nx1 * canvas.width) - padPx);
                            const sy = Math.max(0, Math.floor(r.ny1 * canvas.height) - padPx);
                            const ex = Math.min(canvas.width, Math.ceil(r.nx2 * canvas.width) + padPx);
                            const ey = Math.min(canvas.height, Math.ceil(r.ny2 * canvas.height) + padPx);
                            const sw = ex - sx;
                            const sh = ey - sy;
                            if (sw > 0 && sh > 0) {
                                ctx.drawImage(cleanCanvas, sx, sy, sw, sh, sx, sy, sw, sh);
                            }
                        }
                    }
                } finally {
                    try { page.cleanup(); } catch {}
                }

                const imageDataUrl = canvas.toDataURL('image/png');

                return {
                    ok: true,
                    imageDataUrl,
                    width: canvas.width,
                    height: canvas.height,
                    stdPage: req.stdPage,
                    pdfPage,
                    totalPdfPages: total,
                    layoutKind,
                    mtimeMs: req.mtimeMs,
                    size: req.size,
                    sourcePdfPath: req.readablePath,
                };
            })()
        `, true);
    };

    const runBookmarksInWindow = async ({ readablePath, mtimeMs, size, pageOffset = 0 }) => {
        const win = await ensureOffscreenReady();
        const payload = {
            readablePath,
            mtimeMs,
            size,
            pageOffset: Number.isFinite(Number(pageOffset)) ? Math.trunc(Number(pageOffset)) : 0,
        };

        return win.webContents.executeJavaScript(`
            (async () => {
                const { pdfjsLib, fs } = window.__trackerPdfInit;
                const req = ${JSON.stringify(payload)};
                let st = window.__trackerPdfInit.state;
                if (!st || st.path !== req.readablePath || st.mtimeMs !== req.mtimeMs || st.size !== req.size) {
                    if (st && st.doc) {
                        try { await st.doc.destroy(); } catch {}
                    }
                    const buf = fs.readFileSync(req.readablePath);
                    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                    const doc = await pdfjsLib.getDocument({ data: bytes, verbosity: 0, disableWorker: true }).promise;
                    st = { path: req.readablePath, mtimeMs: req.mtimeMs, size: req.size, doc, numPages: doc.numPages };
                    window.__trackerPdfInit.state = st;
                }

                const total = Math.max(1, st.numPages || 604);
                const is620 = total >= 618 && total <= 625;
                const extraFront = is620 ? Math.max(0, total - 620) : 0;
                const mapToStd = (pdfPg) => {
                    if (is620) return Math.max(1, Math.min(604, pdfPg - extraFront - req.pageOffset));
                    if (total === 605) return Math.max(1, Math.min(604, pdfPg - 1 - req.pageOffset));
                    return Math.max(1, Math.min(604, pdfPg - req.pageOffset));
                };

                const outline = await st.doc.getOutline();
                const items = [];
                const walk = async (nodes, depth) => {
                    if (!Array.isArray(nodes)) return;
                    for (const node of nodes) {
                        let pdfPage = null;
                        if (node?.dest) {
                            try {
                                const dest = typeof node.dest === 'string'
                                    ? await st.doc.getDestination(node.dest)
                                    : node.dest;
                                if (Array.isArray(dest) && dest[0]) {
                                    const idx = await st.doc.getPageIndex(dest[0]);
                                    if (Number.isInteger(idx) && idx >= 0) {
                                        pdfPage = idx + 1;
                                    }
                                }
                            } catch {}
                        }
                        const rawTitle = String(node?.title || '').trim();
                        const stdPage = pdfPage ? mapToStd(pdfPage) : null;
                        items.push({
                            title: rawTitle,
                            pdfPage,
                            stdPage,
                            depth,
                        });
                        if (Array.isArray(node?.items) && node.items.length > 0) {
                            await walk(node.items, depth + 1);
                        }
                    }
                };
                await walk(outline, 0);

                return {
                    ok: true,
                    bookmarks: items,
                    totalPdfPages: total,
                    mtimeMs: req.mtimeMs,
                    size: req.size,
                    sourcePdfPath: req.readablePath,
                };
            })()
        `, true);
    };

    const getPdfBookmarks = (sourcePdfPath, { pageOffset = 0 } = {}) => {
        if (disposed) return Promise.resolve({ ok: false, reason: 'DISPOSED', bookmarks: [] });
        const fresh = getPdfFreshness(sourcePdfPath);
        if (!fresh.ok) return Promise.resolve({ ...fresh, bookmarks: [] });

        return new Promise((resolve) => {
            queue.push({
                priority: 0,
                seq: ++jobSeq,
                cacheKey: `__bookmarks__|${fresh.readablePath}|${fresh.mtimeMs}|${fresh.size}|${pageOffset}`,
                isBookmarkJob: true,
                params: {
                    readablePath: fresh.readablePath,
                    mtimeMs: fresh.mtimeMs,
                    size: fresh.size,
                    pageOffset,
                },
                resolve,
            });
            void drainQueue();
        });
    };

    const drainQueue = async () => {
        if (draining) return;
        draining = true;
        try {
            while (queue.length > 0 && !disposed) {
                queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
                const job = queue.shift();
                if (!job) continue;

                if (job.isBookmarkJob) {
                    try {
                        const bmRes = await runBookmarksInWindow(job.params);
                        job.resolve(bmRes);
                    } catch (err) {
                        resetOffscreenWindow();
                        job.resolve({ ok: false, reason: err?.message || 'BOOKMARKS_FAILED', bookmarks: [] });
                    }
                    continue;
                }

                const cached = lruCache.get(job.cacheKey);
                if (cached) {
                    touchCache(job.cacheKey, cached);
                    job.resolve(cached);
                    continue;
                }

                try {
                    const result = await runRenderInWindow(job.params);
                    if (result?.ok) {
                        touchCache(job.cacheKey, result);
                    }
                    job.resolve(result);
                } catch (err) {
                    resetOffscreenWindow();
                    job.resolve({ ok: false, reason: err?.message || 'RENDER_FAILED' });
                }
            }
        } finally {
            draining = false;
        }
    };

    let jobSeq = 0;

    const enqueueRender = (sourcePdfPath, stdPage, { scale = DEFAULT_SCALE, pageOffset = 0, priority = 0, hiddenAnnotRects = [] } = {}) => {
        if (disposed) return Promise.resolve({ ok: false, reason: 'DISPOSED' });
        const fresh = getPdfFreshness(sourcePdfPath);
        if (!fresh.ok) return Promise.resolve(fresh);

        const sig = `${fresh.mtimeMs}|${fresh.size}`;
        if (fileSignatures.get(fresh.readablePath) !== sig) {
            evictFileCache(fresh.readablePath);
            fileSignatures.set(fresh.readablePath, sig);
        }

        const p = clamp(Math.trunc(Number(stdPage) || 1), 1, 604);
        const effScale = Number(scale) || DEFAULT_SCALE;
        const off = Number.isFinite(Number(pageOffset)) ? Math.trunc(Number(pageOffset)) : 0;
        const cleanHidden = Array.isArray(hiddenAnnotRects) ? hiddenAnnotRects : [];
        const hiddenKey = cleanHidden.length > 0
            ? cleanHidden.map(r => `${Number(r.nx1).toFixed(4)},${Number(r.ny1).toFixed(4)},${Number(r.nx2).toFixed(4)},${Number(r.ny2).toFixed(4)}`).join(';')
            : '';
        const cacheKey = `${fresh.readablePath}|${fresh.mtimeMs}|${fresh.size}|${p}|${effScale}|${off}|${hiddenKey}`;

        const cached = lruCache.get(cacheKey);
        if (cached) {
            touchCache(cacheKey, cached);
            return Promise.resolve(cached);
        }

        const inflight = pendingJobs.get(cacheKey);
        if (inflight) {
            if (priority === 0) {
                const existing = queue.find(q => q.cacheKey === cacheKey);
                if (existing) existing.priority = 0;
            }
            return inflight;
        }

        const promise = new Promise((resolve) => {
            queue.push({
                priority,
                seq: ++jobSeq,
                cacheKey,
                params: {
                    readablePath: fresh.readablePath,
                    mtimeMs: fresh.mtimeMs,
                    size: fresh.size,
                    stdPage: p,
                    scale: effScale,
                    pageOffset: off,
                    hiddenAnnotRects: cleanHidden,
                },
                resolve: (val) => {
                    pendingJobs.delete(cacheKey);
                    resolve(val);
                },
            });
            void drainQueue();
        });

        pendingJobs.set(cacheKey, promise);
        return promise;
    };

    const renderStdPage = (sourcePdfPath, stdPage, opts = {}) => {
        return enqueueRender(sourcePdfPath, stdPage, { ...opts, priority: 0 });
    };

    const prefetchStdPages = (sourcePdfPath, stdPages = [], opts = {}) => {
        if (disposed || !sourcePdfPath) return;
        for (const rawPage of stdPages) {
            const p = Math.trunc(Number(rawPage));
            if (!Number.isInteger(p) || p < 1 || p > 604) continue;
            void enqueueRender(sourcePdfPath, p, { ...opts, priority: 1 }).catch(() => {});
        }
    };

    const invalidatePdf = (sourcePdfPath) => {
        if (!sourcePdfPath) return;
        const targets = new Set([sourcePdfPath]);
        try {
            const readablePath = resolveLatestPdfCopyForReading(sourcePdfPath);
            if (readablePath) targets.add(readablePath);
        } catch { /* ignore */ }
        for (const t of targets) {
            evictFileCache(t);
            fileSignatures.delete(t);
        }
    };

    const dispose = () => {
        disposed = true;
        while (queue.length > 0) {
            const j = queue.shift();
            j?.resolve?.({ ok: false, reason: 'DISPOSED' });
        }
        pendingJobs.clear();
        lruCache.clear();
        fileSignatures.clear();
        resetOffscreenWindow();
    };

    return {
        renderStdPage,
        prefetchStdPages,
        getPdfBookmarks,
        getPdfFreshness,
        invalidatePdf,
        dispose,
    };
}

module.exports = {
    createTrackerPdfRenderer,
    mapStdPageToPdfPage,
    mapPdfPageToStdPage,
};
