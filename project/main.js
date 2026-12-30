const { app, BrowserWindow, ipcMain, globalShortcut, screen, clipboard, shell, dialog, Tray, Menu, nativeImage, session, desktopCapturer } = require('electron');
const { registerAppUpdates } = require('./core/app-update');
const { registerDevMode } = require('./core/dev-mode');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const {
    SESSIONS_ROOT_DIR,
    HUD_STATE_PATH,
    loadHudState,
    saveHudState,
    OUTPUT_HTML_DIR,
    normalizeText,
    getTodayDateStr,
    loadSession,
    saveSession,
    loadOrCreateSession,
    addAudioClipToSession,
    removeClipFromSession,
    redoClipInSession,
    updateClipManualPin,
    readClipAudioDataUrl,
    getQuranTrackerStudents,
    readShortcutMushafs,
    readXodoOpenDocuments,
    resolveLatestPdfCopyForReading,
    matchWindowTitleToStudent,
} = require('./core/session-store');
const {
    renderPdfPagesToImages,
    buildInteractiveHtml,
    saveInteractiveHtmlFile,
    publishAudioSessionToCloud,
} = require('./core/publisher');

let mainWindow = null;
let trackerWindow = null;
let trackerClickThrough = false;
let tray = null;
let devModeController = null;
const loadLiveCore = (relPath) => devModeController ? devModeController.requireModule(relPath) : require(relPath);
let isQuitting = false;
let lastKnownDetectedPdf = '';
let lastActiveStudent = { id: '', name: '', sourcePdfPath: '' };
let preReviewBounds = null;
let preReplayBounds = null;
let currentLogicalMode = 'bar';
let hiddenBeforeReplay = false;
let studentAudioBridge = null;
let trackerController = null;
let trackerPdfRenderer = null;
let hudCommandServer = null;
let moveSaveTimer = null;
let trackerBoundsTimer = null;
let barMovedSinceExpand = false;
let suppressMoveUntil = 0;
let winPdfWorker = null;
let winPdfWorkerReady = false;
let winPdfQueue = [];
let winPdfBuffer = '';
let inflightDetectPromise = null;

function ensureWinPdfWorker() {
    if (process.platform !== 'win32') return null;
    if (winPdfWorker && !winPdfWorker.killed) return winPdfWorker;
    const scriptPath = path.join(__dirname, 'core', 'win-pdf-detector.ps1').replace('app.asar', 'app.asar.unpacked');
    if (!fs.existsSync(scriptPath)) return null;
    winPdfWorkerReady = false;
    winPdfBuffer = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        winPdfBuffer += chunk;
        const lines = winPdfBuffer.split(/\r?\n/);
        winPdfBuffer = lines.pop() || '';
        for (const raw of lines) {
            const trimmed = raw.trim();
            if (!trimmed) continue;
            try {
                const msg = JSON.parse(trimmed);
                if (msg.ready) {
                    winPdfWorkerReady = true;
                    continue;
                }
                const next = winPdfQueue.shift();
                if (next) next.resolve(msg);
            } catch { /* ignore malformed line */ }
        }
    });
    child.on('exit', () => {
        winPdfWorker = null;
        winPdfWorkerReady = false;
        while (winPdfQueue.length) {
            const pending = winPdfQueue.shift();
            if (pending) pending.resolve(null);
        }
    });
    winPdfWorker = child;
    return child;
}

function queryWinDesktopPdfState(timeoutMs = 1500) {
    const child = ensureWinPdfWorker();
    if (!child || !child.stdin || child.killed) return Promise.resolve(null);
    return new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
        };
        const timer = setTimeout(() => {
            const idx = winPdfQueue.findIndex(q => q.resolve === done);
            if (idx !== -1) winPdfQueue.splice(idx, 1);
            done(null);
        }, winPdfWorkerReady ? timeoutMs : 3500);
        winPdfQueue.push({ resolve: done });
        try {
            child.stdin.write('POLL\n');
        } catch {
            done(null);
        }
    });
}

function clampHudCoordinates(x, y, width, height) {
    const primary = screen.getPrimaryDisplay().workArea;
    const rawX = Number.isFinite(Number(x)) ? Number(x) : primary.x + primary.width - width - 10;
    const rawY = Number.isFinite(Number(y)) ? Number(y) : primary.y + Math.round(primary.height * 0.28);
    const display = screen.getDisplayNearestPoint({ x: Math.round(rawX), y: Math.round(rawY) });
    const area = display?.bounds || display?.workArea || primary;
    const clampedX = Math.max(area.x, Math.min(Math.round(rawX), area.x + area.width - width));
    const clampedY = Math.max(area.y, Math.min(Math.round(rawY), area.y + area.height - height));
    return { x: clampedX, y: clampedY };
}

function runExec(cmd, args, opts = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { windowsHide: true, timeout: 6000, ...opts }, (err, stdout, stderr) => {
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

async function detectActivePdfApp() {
    if (inflightDetectPromise) return inflightDetectPromise;
    inflightDetectPromise = detectActivePdfAppImpl().finally(() => {
        inflightDetectPromise = null;
    });
    return inflightDetectPromise;
}

async function detectActivePdfAppImpl() {
    if (process.platform === 'win32') {
        const uiaState = await queryWinDesktopPdfState(1000);
        const openDocs = readXodoOpenDocuments();
        const findOpenDocByTitle = (rawLabel) => {
            const clean = String(rawLabel || '').replace(/\.pdf$/i, '').trim().toLowerCase();
            if (!clean) return null;
            return openDocs.find(d => {
                const base = path.basename(d.fileName, '.pdf').trim().toLowerCase();
                return base === clean || clean.includes(base) || base.includes(clean);
            }) || null;
        };

        if (uiaState) {
            const candidates = [
                ...(Array.isArray(uiaState.selectedTabs) ? uiaState.selectedTabs : []),
                ...(uiaState.fgTitle && !/^xodo$/i.test(uiaState.fgTitle.trim()) ? [uiaState.fgTitle] : []),
                ...(Array.isArray(uiaState.pdfTitles) ? uiaState.pdfTitles.filter(t => !/^xodo$/i.test(String(t || '').trim())) : []),
            ];
            for (const label of candidates) {
                const openMatch = findOpenDocByTitle(label);
                const resolvedPath = openMatch ? (openMatch.originalPath || openMatch.openCopyPath) : '';
                const matched = matchWindowTitleToStudent(label, resolvedPath);
                if (matched) {
                    return {
                        foreground: true,
                        title: openMatch ? openMatch.fileName : label,
                        filePath: matched.sourcePdfPath || resolvedPath,
                    };
                }
            }
        }

        const hasXodoHint = (uiaState?.xodoWinNames?.length || 0) > 0;
        if (openDocs.length > 0 && (hasXodoHint || /Xodo\.exe/i.test((await runExec('tasklist', ['/FI', 'IMAGENAME eq Xodo.exe', '/NH'], { timeout: 1500 })).stdout))) {
            for (const doc of openDocs) {
                const candidateMatch = matchWindowTitleToStudent(doc.fileName, doc.originalPath || doc.openCopyPath);
                if (candidateMatch) {
                    return {
                        foreground: true,
                        title: doc.fileName,
                        filePath: doc.originalPath || doc.openCopyPath,
                    };
                }
            }
            return {
                foreground: true,
                title: openDocs[0].fileName,
                filePath: openDocs[0].originalPath || openDocs[0].openCopyPath,
            };
        }
        return null;
    }

    if (process.platform === 'darwin') {
        const script = [
            'tell application "System Events"',
            '  set frontApp to name of first application process whose frontmost is true',
            '  set docName to ""',
            '  set docPath to ""',
            '  set hasAcrobat to (exists (some application process whose name contains "Acrobat"))',
            '  set hasPreview to (exists process "Preview")',
            '  set checkPreviewFirst to (frontApp is "Preview") or (not hasAcrobat and hasPreview)',
            '  if checkPreviewFirst and hasPreview then',
            '    try',
            '      set docName to name of front window of process "Preview"',
            '    end try',
            '    if docName is "" or docName is "Preview" then',
            '      try',
            '        tell application "Preview"',
            '          if (count of documents) > 0 then',
            '            set d to front document',
            '            set docName to name of d',
            '            try',
            '              set docPath to POSIX path of (path of d)',
            '            end try',
            '          end if',
            '        end tell',
            '      end try',
            '    end if',
            '  else if hasAcrobat then',
            '    try',
            '      set acrobatProc to first application process whose name contains "Acrobat"',
            '      set docName to name of front window of acrobatProc',
            '    end try',
            '    if docName is "" or docName contains "Acrobat" then',
            '      try',
            '        tell application "Adobe Acrobat"',
            '          if (count of documents) > 0 then',
            '            set d to front document',
            '            set docName to name of d',
            '            try',
            '              set docPath to POSIX path of (file alias of d)',
            '            end try',
            '          end if',
            '        end tell',
            '      end try',
            '    end if',
            '  end if',
            '  if docName is not "" then return frontApp & "|" & docName & "|" & docPath',
            'end tell',
            'return ""',
        ].join('\n');

        const lsofPromise = runExec('/usr/sbin/lsof', ['-c', 'AdobeAcrobat', '-c', 'Preview', '-Fn'], { timeout: 2500 });
        const osaPromise = runExec('osascript', ['-e', script], { timeout: 3500 });
        const [lsofRes, osaRes] = await Promise.all([lsofPromise, osaPromise]);

        const openPdfs = [];
        const seenPdfs = new Set();
        for (const rawLine of String(lsofRes?.stdout || '').split(/\r?\n/)) {
            if (!rawLine.startsWith('n/')) continue;
            const p = rawLine.slice(1).trim();
            if (!/\.pdf$/i.test(p)) continue;
            if (/^\/(?:Applications|System)\//i.test(p)) continue;
            if (/^\/Library\//i.test(p) && !/^\/Library\/CloudStorage\//i.test(p)) continue;
            if (seenPdfs.has(p) || !fs.existsSync(p)) continue;
            seenPdfs.add(p);
            openPdfs.push(p);
        }

        const line = String(osaRes?.stdout || '').trim();
        if (line) {
            const [frontApp, rawName, rawFilePath] = line.split('|');
            const title = (rawName || '').trim();
            let filePath = (rawFilePath || '').trim();
            if (!filePath && title) {
                const normTitle = normalizeText(path.basename(title, '.pdf'));
                const matchedOpen = openPdfs.find((p) => {
                    const normBase = normalizeText(path.basename(p, '.pdf'));
                    return normBase === normTitle || normTitle.includes(normBase) || normBase.includes(normTitle);
                });
                if (matchedOpen) filePath = matchedOpen;
            }
            if (title || filePath) {
                return {
                    foreground: /Acrobat|Preview/i.test(frontApp || ''),
                    title: title || path.basename(filePath),
                    filePath,
                };
            }
        }

        if (openPdfs.length > 0) {
            for (const p of openPdfs) {
                const candidate = matchWindowTitleToStudent(path.basename(p), p);
                if (candidate) {
                    return {
                        foreground: true,
                        title: path.basename(p),
                        filePath: candidate.sourcePdfPath || p,
                    };
                }
            }
            return {
                foreground: true,
                title: path.basename(openPdfs[0]),
                filePath: openPdfs[0],
            };
        }
        return null;
    }
    return null;
}

async function triggerAutoSavePdfViewer(sourcePdfPath, lastRecordedAt) {
    if (!sourcePdfPath || !fs.existsSync(sourcePdfPath)) {
        return { saved: false, reason: 'NO_FILE' };
    }
    const beforeMtime = fs.statSync(sourcePdfPath).mtimeMs;
    if (lastRecordedAt && beforeMtime >= lastRecordedAt) {
        return { saved: true, alreadyFresh: true };
    }

    if (process.platform === 'win32') {
        const psSave = [
            'Add-Type -AssemblyName System.Windows.Forms',
            'Add-Type @"',
            'using System;',
            'using System.Text;',
            'using System.Runtime.InteropServices;',
            'public class WinSave {',
            '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
            '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
            '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
            '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
            '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
            '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
            '}',
            '"@',
            '$script:target = [IntPtr]::Zero',
            '$cb = [WinSave+EnumWindowsProc]{ param($h,$l) if ([WinSave]::IsWindowVisible($h)) { $sb = New-Object System.Text.StringBuilder 512; [WinSave]::GetWindowText($h, $sb, 512) | Out-Null; if ($sb.ToString() -match "Xodo") { $script:target = $h; return $false } }; return $true }',
            '[WinSave]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null',
            'if ($script:target -ne [IntPtr]::Zero) { [WinSave]::ShowWindow($script:target, 9) | Out-Null; [WinSave]::SetForegroundWindow($script:target) | Out-Null; Start-Sleep -Milliseconds 180; [System.Windows.Forms.SendKeys]::SendWait("^s"); Write-Output "SENT" }',
        ].join('\n');
        await runExec('powershell.exe', ['-NoProfile', '-Command', psSave], { timeout: 5000 });
    } else if (process.platform === 'darwin') {
        const targetName = path.basename(sourcePdfPath);
        const script = [
            'on run argv',
            '  set targetName to item 1 of argv',
            '  tell application "Adobe Acrobat"',
            '    if (count of documents) > 0 then',
            '      set matchedDocs to (every document whose name is targetName)',
            '      if (count of matchedDocs) > 0 then',
            '        save item 1 of matchedDocs',
            '      else',
            '        save front document',
            '      end if',
            '    end if',
            '  end tell',
            'end run',
        ].join('\n');
        await runExec('osascript', ['-e', script, targetName], { timeout: 5000 });
    }

    const deadline = Date.now() + 2600;
    while (Date.now() < deadline) {
        try {
            const st = fs.statSync(sourcePdfPath);
            if (st.mtimeMs > beforeMtime) return { saved: true, alreadyFresh: false };
        } catch { /* ignore */ }
        await new Promise(r => setTimeout(r, 200));
    }
    return { saved: false, reason: 'TIMEOUT' };
}

async function copyFileToOsClipboard(filePath) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) return { success: false, error: 'الملف غير موجود' };
    if (process.platform === 'win32') {
        const { err } = await runExec('powershell.exe', [
            '-NoProfile',
            '-Sta',
            '-Command',
            'Add-Type -AssemblyName System.Windows.Forms; $list = New-Object System.Collections.Specialized.StringCollection; $list.Add($env:CLIP_PATH) | Out-Null; $data = New-Object System.Windows.Forms.DataObject; $data.SetFileDropList($list); [System.Windows.Forms.Clipboard]::SetDataObject($data, $true, 10, 100);',
        ], { env: { ...process.env, CLIP_PATH: resolved }, timeout: 10000 });
        return err ? { success: false, error: err.message } : { success: true };
    }
    if (process.platform === 'darwin') {
        const jxa = [
            'ObjC.import("AppKit");',
            'function run(argv) {',
            '  const pb = $.NSPasteboard.generalPasteboard;',
            '  pb.clearContents;',
            '  const url = $.NSURL.fileURLWithPath(argv[0]);',
            '  return pb.writeObjects($.NSArray.arrayWithObject(url)) ? "OK" : "FAIL";',
            '}',
        ].join('\n');
        const { err, stdout } = await runExec('osascript', ['-l', 'JavaScript', '-e', jxa, resolved], { timeout: 8000 });
        return (!err && stdout.trim() === 'OK') ? { success: true } : { success: false, error: err?.message || 'تعذر النسخ' };
    }
    return { success: false, error: 'غير مدعوم' };
}

function createWindow() {
    const savedHud = loadHudState();
    const forceReplayArg = process.argv.includes('--hud-mode=replay');
    const savedMode = savedHud?.mode === 'pill' ? 'pill' : 'bar';
    const initialMode = forceReplayArg ? 'replay' : savedMode;
    currentLogicalMode = initialMode;
    const initW = initialMode === 'pill' ? 136 : 432;
    const initH = initialMode === 'pill' ? 156 : (initialMode === 'replay' ? 112 : 192);
    const startX = initialMode === 'pill' && Number.isFinite(Number(savedHud?.pillPos?.x))
        ? savedHud.pillPos.x
        : savedHud?.x;
    const startY = initialMode === 'pill' && Number.isFinite(Number(savedHud?.pillPos?.y))
        ? savedHud.pillPos.y
        : savedHud?.y;
    const pos = clampHudCoordinates(startX, startY, initW, initH);

    mainWindow = new BrowserWindow({
        width: initW,
        height: initH,
        x: pos.x,
        y: pos.y,
        title: 'المصحح الصوتي',
        icon: path.join(__dirname, '.icons', process.platform === 'win32' ? 'app-icon.ico' : 'app-icon.png'),
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: false,
        hasShadow: false,
        skipTaskbar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
            additionalArguments: [`--hud-mode=${initialMode}`],
        },
    });
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (process.platform === 'darwin') mainWindow.setAlwaysOnTop(true, 'floating');
    else mainWindow.setAlwaysOnTop(true, 'screen-saver');

    const persistCurrentBounds = (fromUserMove = false) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const b = mainWindow.getBounds();
        if (b.width > 460 || currentLogicalMode === 'replay') return; // Never overwrite docked bar/pill position with Review or Replay
        const isPill = b.width <= 160;
        if (isPill) {
            saveHudState({ x: b.x, y: b.y, mode: 'pill', pillPos: { x: b.x, y: b.y } });
        } else {
            if (fromUserMove) barMovedSinceExpand = true;
            saveHudState({ x: b.x, y: b.y, mode: 'bar' });
        }
    };

    mainWindow.on('moved', () => {
        if (Date.now() < suppressMoveUntil) return;
        if (moveSaveTimer) clearTimeout(moveSaveTimer);
        moveSaveTimer = setTimeout(() => persistCurrentBounds(true), 220);
    });
    mainWindow.on('show', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setSkipTaskbar(true);
        }
        syncHudVisibleMarker(true);
        updateTrayMenu();
    });
    mainWindow.on('hide', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setSkipTaskbar(true);
        }
        syncHudVisibleMarker(false);
        updateTrayMenu();
    });
    mainWindow.on('closed', () => {
        syncHudVisibleMarker(false);
    });
    mainWindow.on('close', (ev) => {
        if (moveSaveTimer) {
            clearTimeout(moveSaveTimer);
            moveSaveTimer = null;
        }
        persistCurrentBounds(false);
        if (!isQuitting) {
            ev.preventDefault();
            hideHudWindow();
        }
    });
    mainWindow.webContents.on('render-process-gone', (_ev, details) => {
        if (isQuitting) return;
        if (details?.reason !== 'clean-exit') {
            setTimeout(() => {
                if (!mainWindow || mainWindow.isDestroyed()) {
                    createWindow();
                } else {
                    mainWindow.reload();
                    showHudWindow();
                }
            }, 300);
        }
    });

    const devUrl = devModeController?.getOverrideStartUrl?.() || process.env.VITE_DEV_SERVER_URL;
    if (devUrl) {
        mainWindow.loadURL(devUrl);
    } else {
        mainWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
    }
    syncHudVisibleMarker(true);
}

function showHudWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
    }
    if (process.platform === 'darwin') {
        app.show();
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    try {
        const b = mainWindow.getBounds();
        const clamped = clampHudCoordinates(b.x, b.y, b.width, b.height);
        if (clamped.x !== b.x || clamped.y !== b.y) {
            mainWindow.setPosition(clamped.x, clamped.y);
        }
    } catch { /* ignore bounds check */ }
    mainWindow.setSkipTaskbar(true);
    mainWindow.show();
    if (process.platform === 'darwin') {
        app.focus({ steal: true });
    }
    mainWindow.focus();
    mainWindow.webContents.focus();
    void detectAndSyncActiveStudent({ timeoutMs: 1800, notifyHud: true, allowWhenTrackerActive: false });
}

function hideHudWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.hide();
    mainWindow.setSkipTaskbar(true);
    if (process.platform === 'darwin') {
        app.hide();
    }
}

function toggleHudVisibility() {
    if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
    }
    if (mainWindow.isVisible()) {
        hideHudWindow();
    } else {
        showHudWindow();
    }
}

function buildHudMenu() {
    const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    const devStatus = devModeController?.getStatus?.();
    const devItems = devStatus?.available
        ? [
            { type: 'separator' },
            {
                label: devStatus.active
                    ? (devStatus.mainOutdated ? 'تحديث محرك التشغيل (وضع المطور)' : 'العودة للنسخة المثبتة')
                    : 'تشغيل وضع المطور (بدون بناء)',
                click: () => { void devModeController.toggleDevMode(); },
            },
        ]
        : [];
    return Menu.buildFromTemplate([
        visible
            ? { label: 'إخفاء بجانب الساعة', click: () => hideHudWindow() }
            : { label: 'إظهار المصحح الصوتي', click: () => showHudWindow() },
        ...(trackerWindow && !trackerWindow.isDestroyed() && trackerWindow.isVisible() && trackerClickThrough
            ? [{
                label: 'إلغاء وضع الرؤية فقط (تفعيل النقر على المتتبع)',
                click: () => {
                    trackerClickThrough = false;
                    applyTrackerClickThrough(false, true);
                    trackerWindow?.focus?.();
                    updateTrayMenu();
                },
            }]
            : []),
        ...devItems,
        { type: 'separator' },
        {
            label: 'إغلاق المصحح الصوتي',
            click: () => {
                isQuitting = true;
                app.quit();
            },
        },
    ]);
}

function updateTrayMenu() {
    if (!tray || tray.isDestroyed()) return;
    tray.setContextMenu(buildHudMenu());
}

function createTray() {
    if (tray && !tray.isDestroyed()) return tray;
    const pngPath = path.join(__dirname, '.icons', 'app-icon.png');
    const icoPath = path.join(__dirname, '.icons', 'app-icon.ico');
    let trayIcon = fs.existsSync(pngPath)
        ? nativeImage.createFromPath(pngPath)
        : (fs.existsSync(icoPath) ? nativeImage.createFromPath(icoPath) : nativeImage.createEmpty());
    if (!trayIcon.isEmpty()) {
        trayIcon = trayIcon.resize({ width: 32, height: 32 });
    }
    tray = new Tray(trayIcon);
    tray.setToolTip(process.platform === 'darwin' ? 'المصحح الصوتي (Fn + R)' : 'المصحح الصوتي (RCtrl + R)');
    tray.on('click', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isVisible()) hideHudWindow();
        else showHudWindow();
    });
    updateTrayMenu();
    return tray;
}

function createMacAppMenu() {
    if (process.platform !== 'darwin') return;
    const sendEditAction = (action) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('hud-edit-action', action);
        }
    };
    const menu = Menu.buildFromTemplate([
        {
            label: 'المصحح الصوتي',
            submenu: [
                { role: 'about' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                {
                    label: 'إغلاق المصحح الصوتي',
                    accelerator: 'Cmd+Q',
                    click: () => {
                        isQuitting = true;
                        app.quit();
                    },
                },
            ],
        },
        {
            label: 'Edit',
            submenu: [
                { label: 'Undo', accelerator: 'Cmd+Z', click: () => sendEditAction('undo') },
                { label: 'Redo', accelerator: 'Shift+Cmd+Z', click: () => sendEditAction('redo') },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' },
            ],
        },
    ]);
    Menu.setApplicationMenu(menu);
}

function applyTrackerClickThrough(enabled, notifyRenderer = false) {
    if (!trackerWindow || trackerWindow.isDestroyed()) return;
    if (enabled) {
        trackerWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
        trackerWindow.setIgnoreMouseEvents(false);
    }
    if (notifyRenderer && !trackerWindow.webContents.isDestroyed()) {
        trackerWindow.webContents.send('tracker:click-through-changed', Boolean(enabled));
    }
}

const TRACKER_ASPECT_RATIO = 460 / 720;
const DEFAULT_TRACKER_BOUNDS = { x: -936, y: 339, width: 808, height: 1265 };
let trackerResizeSession = null;

function ensureTrackerWindow() {
    if (trackerWindow && !trackerWindow.isDestroyed()) return trackerWindow;

    const savedHud = loadHudState();
    const savedB = savedHud?.trackerBounds;
    const base = (savedB && Number.isFinite(Number(savedB.width)) && Number.isFinite(Number(savedB.height)) && Number(savedB.width) >= 320)
        ? {
            x: Number.isFinite(Number(savedB.x)) ? Math.round(Number(savedB.x)) : DEFAULT_TRACKER_BOUNDS.x,
            y: Number.isFinite(Number(savedB.y)) ? Math.round(Number(savedB.y)) : DEFAULT_TRACKER_BOUNDS.y,
            width: Math.round(Number(savedB.width)),
            height: Math.round(Number(savedB.height)),
        }
        : { ...DEFAULT_TRACKER_BOUNDS };

    const targetDisplay = screen.getDisplayNearestPoint({
        x: Math.round(base.x + base.width / 2),
        y: Math.round(base.y + base.height / 2),
    });
    const area = targetDisplay?.workArea || screen.getPrimaryDisplay().workArea;
    const maxW = Math.max(320, Math.min(area.width - 16, Math.round((area.height - 16) * TRACKER_ASPECT_RATIO)));
    const width = Math.max(320, Math.min(base.width, maxW));
    const height = Math.round(width / TRACKER_ASPECT_RATIO);
    const pos = clampHudCoordinates(base.x, base.y, width, height);

    trackerWindow = new BrowserWindow({
        width,
        height,
        x: pos.x,
        y: pos.y,
        minWidth: 340,
        minHeight: 420,
        title: 'متتبع التسميع',
        icon: path.join(__dirname, '.icons', process.platform === 'win32' ? 'app-icon.ico' : 'app-icon.png'),
        frame: false,
        thickFrame: false,
        useContentSize: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: true,
        hasShadow: false,
        skipTaskbar: true,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
            additionalArguments: ['--hud-window=tracker'],
        },
    });
    trackerWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (process.platform === 'darwin') trackerWindow.setAlwaysOnTop(true, 'floating');
    else trackerWindow.setAlwaysOnTop(true, 'screen-saver');

    const saveTrackerBounds = () => {
        if (!trackerWindow || trackerWindow.isDestroyed()) return;
        const b = trackerWindow.getBounds();
        saveHudState({ trackerBounds: { x: b.x, y: b.y, width: b.width, height: b.height } });
    };

    trackerWindow.on('moved', () => {
        if (trackerBoundsTimer) clearTimeout(trackerBoundsTimer);
        trackerBoundsTimer = setTimeout(saveTrackerBounds, 250);
    });
    trackerWindow.on('resized', () => {
        if (trackerBoundsTimer) clearTimeout(trackerBoundsTimer);
        trackerBoundsTimer = setTimeout(saveTrackerBounds, 250);
    });
    trackerWindow.on('close', (ev) => {
        saveTrackerBounds();
        if (!isQuitting) {
            ev.preventDefault();
            if (trackerController?.isActive()) {
                void stopTrackerSession();
            } else if (trackerWindow && !trackerWindow.isDestroyed()) {
                trackerWindow.hide();
            }
        }
    });

    const devUrl = devModeController?.getOverrideStartUrl?.() || process.env.VITE_DEV_SERVER_URL;
    if (devUrl) {
        trackerWindow.loadURL(devUrl);
    } else {
        trackerWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
    }
    trackerWindow.on('show', () => updateTrayMenu());
    trackerWindow.on('hide', () => updateTrayMenu());
    trackerWindow.on('app-command', (ev, cmd) => {
        if (cmd === 'browser-backward' || cmd === 'browser-forward') {
            ev.preventDefault();
            if (trackerWindow && !trackerWindow.isDestroyed()) {
                trackerWindow.webContents.send('tracker:nav-page', cmd === 'browser-backward' ? 1 : -1);
            }
        }
    });
    applyTrackerClickThrough(trackerClickThrough, false);
    return trackerWindow;
}

function showTrackerWindowInactive() {
    const win = ensureTrackerWindow();
    if (!win || win.isDestroyed()) return;
    let revealed = false;
    const reveal = () => {
        if (revealed || !win || win.isDestroyed()) return;
        revealed = true;
        if (win.isMinimized()) win.restore();
        win.setSkipTaskbar(true);
        if (process.platform === 'darwin') win.setAlwaysOnTop(true, 'floating');
        else win.setAlwaysOnTop(true, 'screen-saver');
        if (win.isVisible()) {
            if (typeof win.moveTop === 'function') win.moveTop();
        } else {
            win.showInactive();
            if (typeof win.moveTop === 'function') win.moveTop();
        }
        if (!win.webContents.isDestroyed()) {
            win.webContents.send('tracker:summoned');
        }
    };
    if (win.webContents.isLoading()) {
        win.once('ready-to-show', reveal);
    } else {
        reveal();
    }
}

async function detectAndSyncActiveStudent({ timeoutMs = 1800, notifyHud = true, allowWhenTrackerActive = false } = {}) {
    try {
        const detected = await Promise.race([
            detectActivePdfApp(),
            new Promise(resolve => setTimeout(() => resolve(null), timeoutMs)),
        ]);
        if (!detected) return { detected: null, match: null, mushafKey: '' };
        const store = loadLiveCore('./core/session-store');
        const match = store.matchWindowTitleToStudent(detected.title, detected.filePath);
        if (match?.sourcePdfPath) lastKnownDetectedPdf = match.sourcePdfPath;
        if (match?.studentName && (allowWhenTrackerActive || !trackerController?.isActive())) {
            lastActiveStudent = {
                id: match.studentId || '',
                name: match.studentName,
                sourcePdfPath: match.sourcePdfPath || '',
            };
            trackerController?.updateStudent(lastActiveStudent);
        }
        if (notifyHud && match?.studentName && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('hud-shortcut', 'refresh-student', match);
        }
        const mushafKey = (match?.studentName ? lastActiveStudent.sourcePdfPath : '')
            || match?.sourcePdfPath
            || (match?.studentName ? (lastActiveStudent.id || lastActiveStudent.name) : '')
            || '';
        return { detected, match, mushafKey };
    } catch {
        return { detected: null, match: null, mushafKey: '' };
    }
}

async function startTrackerSession(studentPayload) {
    if (!trackerController) return null;
    let mushafKey = '';
    if (studentPayload) {
        lastActiveStudent = {
            id: studentPayload.id || '',
            name: studentPayload.name || '',
            sourcePdfPath: studentPayload.sourcePdfPath || '',
        };
        mushafKey = lastActiveStudent.sourcePdfPath || lastActiveStudent.name || '';
    } else {
        const syncRes = await detectAndSyncActiveStudent({
            timeoutMs: 1800,
            notifyHud: true,
            allowWhenTrackerActive: true,
        });
        mushafKey = syncRes.mushafKey || lastActiveStudent.sourcePdfPath || lastActiveStudent.name || '';
    }

    const startPromise = trackerController.start({ student: lastActiveStudent, mushafKey });
    showTrackerWindowInactive();
    return startPromise;
}

async function stopTrackerSession() {
    if (trackerWindow && !trackerWindow.isDestroyed()) {
        try {
            if (trackerWindow.isFocused()) {
                trackerWindow.blur();
            }
        } catch { /* ignore */ }
        trackerWindow.hide();
    }
    if (!trackerController) return null;
    return trackerController.stop({ saveToPdf: true });
}

async function toggleTrackerSession(studentPayload) {
    const windowVisible = Boolean(trackerWindow && !trackerWindow.isDestroyed() && trackerWindow.isVisible());
    if (trackerController?.isActive() || windowVisible) {
        return stopTrackerSession();
    }
    return startTrackerSession(studentPayload);
}

function registerShortcuts() {
    try {
        globalShortcut.register('F18', () => {
            void toggleTrackerSession();
        });
    } catch { /* ignore shortcut collision */ }

    try {
        globalShortcut.register('F19', () => {
            summonReplayHud();
        });
    } catch { /* ignore shortcut collision */ }

    const bindings = [
        ['F20', 'toggle-record'],
        ['F22', 'undo-last'],
        ['F21', 'redo-last'],
        ['F17', 'finish-export'],
    ];
    for (const [accel, action] of bindings) {
        try {
            globalShortcut.register(accel, () => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('hud-shortcut', action);
                }
            });
        } catch { /* ignore shortcut collision */ }
    }
}

const HUD_PID_PATH = path.join(path.dirname(HUD_STATE_PATH), 'hud.pid');
const HUD_VISIBLE_PATH = path.join(path.dirname(HUD_STATE_PATH), 'hud.visible');
const HUD_CMD_ENDPOINT = process.platform === 'win32'
    ? '\\\\.\\pipe\\QuranAudioCorrector_CMD'
    : path.join(path.dirname(HUD_STATE_PATH), 'hud.sock');

function summonReplayHud() {
    const wasVisible = Boolean(
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized()
    );
    if (currentLogicalMode !== 'replay') {
        hiddenBeforeReplay = !wasVisible;
    }
    if (!wasVisible) {
        showHudWindow();
    } else if (currentLogicalMode !== 'replay' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.focus();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        const sendReplayEvent = () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('hud-shortcut', 'toggle-replay', { hiddenBeforeReplay });
            }
        };
        if (mainWindow.webContents.isLoading()) {
            mainWindow.webContents.once('did-finish-load', sendReplayEvent);
        } else {
            sendReplayEvent();
        }
    }
}

function startHudCommandServer() {
    if (hudCommandServer) return;
    if (process.platform !== 'win32') {
        try {
            fs.mkdirSync(path.dirname(HUD_CMD_ENDPOINT), { recursive: true });
            if (fs.existsSync(HUD_CMD_ENDPOINT)) fs.unlinkSync(HUD_CMD_ENDPOINT);
        } catch { /* ignore */ }
    }
    const server = net.createServer((socket) => {
        let buf = '';
        socket.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || '';
            for (const raw of lines) {
                const cmd = raw.trim();
                if (cmd === 'toggle-replay') {
                    summonReplayHud();
                } else if (cmd === 'toggle-tracker') {
                    void toggleTrackerSession();
                } else if (cmd === 'toggle-hud') {
                    toggleHudVisibility();
                } else if (cmd === 'show') {
                    showHudWindow();
                } else if (cmd === 'toggle-record' && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
                    mainWindow.webContents.send('hud-shortcut', 'toggle-record');
                }
            }
        });
        socket.on('error', () => {});
    });
    server.on('error', () => {});
    server.listen(HUD_CMD_ENDPOINT);
    hudCommandServer = server;
}

function syncHudVisibleMarker(visible) {
    if (process.platform === 'win32') return;
    try {
        if (visible) {
            fs.mkdirSync(path.dirname(HUD_VISIBLE_PATH), { recursive: true });
            fs.writeFileSync(HUD_VISIBLE_PATH, String(process.pid), 'utf8');
        } else if (fs.existsSync(HUD_VISIBLE_PATH) && fs.readFileSync(HUD_VISIBLE_PATH, 'utf8').trim() === String(process.pid)) {
            fs.unlinkSync(HUD_VISIBLE_PATH);
        }
    } catch { /* ignore */ }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (_event, argv) => {
        if (Array.isArray(argv) && argv.includes('--hud-mode=replay')) {
            summonReplayHud();
        } else if (Array.isArray(argv) && argv.includes('--hud-mode=tracker')) {
            void toggleTrackerSession();
        } else {
            showHudWindow();
        }
    });
    app.whenReady().then(async () => {
        if (process.platform === 'darwin' && app.dock?.hide) {
            app.dock.hide();
        }
        fs.mkdirSync(SESSIONS_ROOT_DIR, { recursive: true });
        try { fs.writeFileSync(HUD_PID_PATH, String(process.pid), 'utf8'); } catch { /* ignore */ }
        session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
            try {
                const sources = await desktopCapturer.getSources({ types: ['screen'] });
                callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {});
            } catch {
                callback({});
            }
        });
        devModeController = registerDevMode({
            app,
            ipcMain,
            dialog,
            getMainWindow: () => mainWindow,
            onStatusChange: updateTrayMenu,
        });
        await devModeController.prepareFullDevUrl();
        createMacAppMenu();
        createWindow();
        createTray();
        registerShortcuts();
        startHudCommandServer();
        ensureWinPdfWorker();
        trackerController = loadLiveCore('./core/tracker-controller').createTrackerController({
            baseDir: __dirname,
            userDataDir: app.getPath('userData'),
            beforePdfWrite: async (pdfPath) => {
                await triggerAutoSavePdfViewer(pdfPath);
            },
            onStateChange: (state) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('tracker:state', state);
                }
                if (trackerWindow && !trackerWindow.isDestroyed()) {
                    trackerWindow.webContents.send('tracker:state', state);
                }
            },
            onMistakeAlert: (mistake) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('tracker:mistake-alert', mistake);
                }
                if (trackerWindow && !trackerWindow.isDestroyed()) {
                    trackerWindow.webContents.send('tracker:mistake-alert', mistake);
                }
            },
            onSaveReport: (res) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('tracker:save-result', res);
                }
            },
        });
        studentAudioBridge = loadLiveCore('./core/student-audio-bridge').createStudentAudioBridge({
            userDataDir: app.getPath('userData'),
            baseDir: __dirname,
            onAudioChunk: (chunk) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('student-audio:chunk', chunk);
                }
                if (trackerController && trackerController.isActive()) {
                    trackerController.pushAudioChunk(chunk);
                }
            },
            onStatus: (st) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('student-audio:status', st);
                }
            },
        });
        void studentAudioBridge.start();
        registerAppUpdates({ app, ipcMain, shell, dialog, getMainWindow: () => mainWindow });
        if (process.argv.includes('--hud-mode=tracker')) {
            void toggleTrackerSession();
        }
    });
    if (process.platform !== 'win32') {
        process.on('SIGUSR1', () => {
            toggleHudVisibility();
        });
        process.on('SIGUSR2', () => {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
                mainWindow.webContents.send('hud-shortcut', 'toggle-record');
            }
        });
    }
    app.on('activate', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            showHudWindow();
        } else {
            createWindow();
        }
    });
}

app.on('before-quit', () => {
    isQuitting = true;
});

app.on('will-quit', () => {
    syncHudVisibleMarker(false);
    try {
        if (fs.existsSync(HUD_PID_PATH) && fs.readFileSync(HUD_PID_PATH, 'utf8').trim() === String(process.pid)) {
            fs.unlinkSync(HUD_PID_PATH);
        }
    } catch { /* ignore */ }
    if (trackerController) {
        try { void trackerController.stop({ saveToPdf: false }); } catch { /* ignore */ }
        trackerController = null;
    }
    if (trackerWindow && !trackerWindow.isDestroyed()) {
        try { trackerWindow.destroy(); } catch { /* ignore */ }
        trackerWindow = null;
    }
    if (trackerPdfRenderer) {
        try { trackerPdfRenderer.dispose(); } catch { /* ignore */ }
        trackerPdfRenderer = null;
    }
    if (studentAudioBridge) {
        try { studentAudioBridge.stop(); } catch { /* ignore */ }
        studentAudioBridge = null;
    }
    if (hudCommandServer) {
        try { hudCommandServer.close(); } catch { /* ignore */ }
        hudCommandServer = null;
        if (process.platform !== 'win32') {
            try { if (fs.existsSync(HUD_CMD_ENDPOINT)) fs.unlinkSync(HUD_CMD_ENDPOINT); } catch { /* ignore */ }
        }
    }
    globalShortcut.unregisterAll();
    if (tray && !tray.isDestroyed()) {
        try { tray.destroy(); } catch { /* ignore */ }
    }
    if (winPdfWorker && !winPdfWorker.killed) {
        try { winPdfWorker.kill(); } catch { /* ignore */ }
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// === IPC Handlers ===

ipcMain.handle('hud:show-context-menu', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    buildHudMenu().popup({ window: mainWindow });
});

ipcMain.handle('hud:hide-to-tray', () => {
    hideHudWindow();
    return { ok: true };
});

ipcMain.handle('hud:resize', (_event, { width, height, anchorSide, modeName }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    const bounds = mainWindow.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const area = display.bounds || display.workArea;
    const workArea = display.workArea || area;
    const nextW = Math.round(Math.max(68, Math.min(Number(width) || 78, workArea.width - 20)));
    const nextH = Math.round(Math.max(88, Math.min(Number(height) || 112, workArea.height - 20)));
    const resolvedMode = modeName || (anchorSide === 'center' ? 'review' : (nextW <= 160 ? 'pill' : 'bar'));
    const prevLogicalMode = currentLogicalMode;
    currentLogicalMode = resolvedMode;

    if (anchorSide === 'center') {
        if (bounds.width <= 460 && prevLogicalMode !== 'replay') preReviewBounds = { ...bounds };
        suppressMoveUntil = Date.now() + 400;
        const centerX = Math.max(workArea.x + 8, Math.round(workArea.x + (workArea.width - nextW) / 2));
        const centerY = Math.max(workArea.y + 8, Math.round(workArea.y + (workArea.height - nextH) / 2));
        mainWindow.setBounds({ x: centerX, y: centerY, width: nextW, height: nextH });
        return { ok: true };
    }

    if (preReviewBounds) {
        suppressMoveUntil = Date.now() + 400;
        const restoredPos = clampHudCoordinates(preReviewBounds.x, preReviewBounds.y, nextW, nextH);
        preReviewBounds = null;
        mainWindow.setBounds({ x: restoredPos.x, y: restoredPos.y, width: nextW, height: nextH });
        return { ok: true };
    }

    if (resolvedMode === 'replay') {
        if (prevLogicalMode !== 'replay') {
            preReplayBounds = { ...bounds, wasPill: bounds.width <= 160 };
        }
        suppressMoveUntil = Date.now() + 400;
        const onRightHalf = (bounds.x + bounds.width / 2) > (area.x + area.width / 2);
        const onBottomHalf = (bounds.y + bounds.height / 2) > (area.y + area.height / 2);
        const rawX = bounds.width <= 160
            ? (onRightHalf ? (bounds.x + bounds.width - nextW) : bounds.x)
            : bounds.x;
        const rawY = onBottomHalf ? (bounds.y + bounds.height - nextH) : bounds.y;
        const clamped = clampHudCoordinates(rawX, rawY, nextW, nextH);
        mainWindow.setBounds({ x: clamped.x, y: clamped.y, width: nextW, height: nextH });
        return { ok: true };
    }

    if (preReplayBounds) {
        suppressMoveUntil = Date.now() + 400;
        const target = preReplayBounds;
        preReplayBounds = null;
        if ((resolvedMode === 'pill') === target.wasPill) {
            const restored = clampHudCoordinates(target.x, target.y, nextW, nextH);
            mainWindow.setBounds({ x: restored.x, y: restored.y, width: nextW, height: nextH });
            return { ok: true };
        }
    }

    if (bounds.width === nextW && bounds.height === nextH) {
        return { ok: true };
    }

    suppressMoveUntil = Date.now() + 400;
    const targetMode = nextW <= 160 ? 'pill' : 'bar';
    const currentIsPill = bounds.width <= 160;

    if (currentIsPill && targetMode === 'bar') {
        // Remember exact pill coordinates before expanding, then grow away from screen edges
        const pillPos = { x: bounds.x, y: bounds.y };
        barMovedSinceExpand = false;
        const onRightHalf = (bounds.x + bounds.width / 2) > (area.x + area.width / 2);
        const onBottomHalf = (bounds.y + bounds.height / 2) > (area.y + area.height / 2);
        const rawX = onRightHalf ? (bounds.x + bounds.width - nextW) : bounds.x;
        const rawY = onBottomHalf ? (bounds.y + bounds.height - nextH) : bounds.y;
        const clamped = clampHudCoordinates(rawX, rawY, nextW, nextH);
        mainWindow.setBounds({ x: clamped.x, y: clamped.y, width: nextW, height: nextH });
        saveHudState({ x: clamped.x, y: clamped.y, mode: 'bar', pillPos });
        return { ok: true };
    }

    if (!currentIsPill && targetMode === 'pill') {
        const saved = loadHudState();
        if (!barMovedSinceExpand && Number.isFinite(Number(saved?.pillPos?.x)) && Number.isFinite(Number(saved?.pillPos?.y))) {
            const restoredPill = clampHudCoordinates(saved.pillPos.x, saved.pillPos.y, nextW, nextH);
            mainWindow.setBounds({ x: restoredPill.x, y: restoredPill.y, width: nextW, height: nextH });
            saveHudState({ x: restoredPill.x, y: restoredPill.y, mode: 'pill', pillPos: restoredPill });
            return { ok: true };
        }
        const onRightHalf = (bounds.x + bounds.width / 2) > (area.x + area.width / 2);
        const onBottomHalf = (bounds.y + bounds.height / 2) > (area.y + area.height / 2);
        const rawX = onRightHalf ? (bounds.x + bounds.width - nextW) : bounds.x;
        const rawY = onBottomHalf ? (bounds.y + bounds.height - nextH) : bounds.y;
        const clamped = clampHudCoordinates(rawX, rawY, nextW, nextH);
        mainWindow.setBounds({ x: clamped.x, y: clamped.y, width: nextW, height: nextH });
        saveHudState({ x: clamped.x, y: clamped.y, mode: 'pill', pillPos: clamped });
        return { ok: true };
    }

    const clamped = clampHudCoordinates(bounds.x, bounds.y, nextW, nextH);
    mainWindow.setBounds({ x: clamped.x, y: clamped.y, width: nextW, height: nextH });
    saveHudState({ x: clamped.x, y: clamped.y, mode: targetMode });
    return { ok: true };
});

ipcMain.handle('hud:snap-edge', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
    const bounds = mainWindow.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    const snapRight = (bounds.x + bounds.width / 2) > (area.x + area.width / 2);
    const nextX = snapRight ? area.x + area.width - bounds.width - 10 : area.x + 10;
    const nextY = Math.max(area.y + 10, Math.min(bounds.y, area.y + area.height - bounds.height - 10));
    mainWindow.setPosition(Math.round(nextX), Math.round(nextY));
    if (bounds.width <= 460) {
        saveHudState({ x: Math.round(nextX), y: Math.round(nextY), mode: bounds.width <= 160 ? 'pill' : 'bar' });
    }
    return { ok: true, side: snapRight ? 'right' : 'left' };
});

ipcMain.handle('hud:get-state', () => {
    return loadHudState();
});

ipcMain.handle('hud:save-mic', (_event, payload) => {
    return saveHudState({
        micDeviceId: String(payload?.deviceId || ''),
        micLabel: String(payload?.label || ''),
    });
});

ipcMain.handle('hud:save-call-sink', (_event, payload) => {
    return saveHudState({
        callSinkDeviceId: String(payload?.deviceId || ''),
        callSinkLabel: String(payload?.label || ''),
    });
});

ipcMain.handle('hud:restore-after-replay', (_event, payload) => {
    if (payload?.hide && hiddenBeforeReplay) {
        hiddenBeforeReplay = false;
        hideHudWindow();
    } else {
        hiddenBeforeReplay = false;
    }
    return { ok: true };
});

ipcMain.handle('student-audio:get-status', () => {
    return studentAudioBridge ? studentAudioBridge.getStatus() : { mode: 'fallback-loopback', state: 'idle', pid: 0, vmAvailable: false };
});

ipcMain.handle('student-audio:set-replay-routing', (_event, payload) => {
    if (!studentAudioBridge) return { ok: false };
    const ok = studentAudioBridge.setReplayRouting(Boolean(payload?.active), payload?.isolateLocalMonitoring !== false);
    return { ok };
});

ipcMain.handle('tracker:toggle', async (_event, payload) => {
    return toggleTrackerSession(payload?.student);
});

ipcMain.handle('tracker:get-state', () => {
    return trackerController ? trackerController.getSnapshotState() : null;
});

ipcMain.handle('tracker:get-surahs', async () => {
    return trackerController ? trackerController.getSurahs() : [];
});

ipcMain.handle('tracker:get-page', async (_event, page) => {
    return trackerController ? trackerController.getPage(page) : null;
});

function ensureTrackerPdfRenderer() {
    if (!trackerPdfRenderer) {
        const mod = loadLiveCore('./core/tracker-pdf-renderer');
        trackerPdfRenderer = mod.createTrackerPdfRenderer({ BrowserWindow, baseDir: __dirname });
    }
    return trackerPdfRenderer;
}

async function resolveCurrentStudentPdfPath() {
    const candidates = [
        trackerController?.getSnapshotState?.()?.student?.sourcePdfPath,
        lastActiveStudent?.sourcePdfPath,
        lastKnownDetectedPdf,
    ];
    for (const raw of candidates) {
        const p = String(raw || '').trim();
        if (p && fs.existsSync(p)) return p;
    }
    try {
        const detected = await Promise.race([
            detectActivePdfApp(),
            new Promise(resolve => setTimeout(() => resolve(null), 400)),
        ]);
        if (detected) {
            const store = loadLiveCore('./core/session-store');
            const match = store.matchWindowTitleToStudent(detected.title, detected.filePath);
            const resolved = match?.sourcePdfPath || detected.filePath || '';
            if (resolved && fs.existsSync(resolved)) {
                lastKnownDetectedPdf = resolved;
                if (match?.studentName) {
                    lastActiveStudent = {
                        id: match.studentId || '',
                        name: match.studentName,
                        sourcePdfPath: resolved,
                    };
                    if (trackerController && trackerController.getSnapshotState()?.student?.sourcePdfPath !== resolved) {
                        trackerController.updateStudent(lastActiveStudent);
                    }
                }
                return resolved;
            }
        }
    } catch { /* ignore detection fallback failure */ }
    return '';
}

ipcMain.handle('tracker:get-pdf-page', async (_event, payload = {}) => {
    const page = Math.max(1, Math.min(604, Math.trunc(Number(payload?.page) || 1)));
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', stdPage: page };
    }
    const renderer = ensureTrackerPdfRenderer();
    const scale = Number(payload?.scale) || undefined;
    const hiddenAnnotRects = Array.isArray(payload?.hiddenAnnotRects) ? payload.hiddenAnnotRects : [];
    const res = await renderer.renderStdPage(pdfPath, page, { scale, hiddenAnnotRects });
    if (res?.ok && payload?.prefetchAdjacent !== false) {
        renderer.prefetchStdPages(pdfPath, [page + 1, page - 1], { scale });
    }
    return {
        ...res,
        requestedPdfPath: pdfPath,
    };
});

ipcMain.handle('tracker:check-pdf-freshness', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath) return { ok: false, reason: 'NO_PDF' };
    const renderer = ensureTrackerPdfRenderer();
    return {
        ...renderer.getPdfFreshness(pdfPath),
        sourcePdfPath: pdfPath,
    };
});

ipcMain.handle('tracker:get-bookmarks', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', bookmarks: [] };
    }
    const renderer = ensureTrackerPdfRenderer();
    const res = await renderer.getPdfBookmarks(pdfPath);
    return {
        ...res,
        requestedPdfPath: pdfPath,
    };
});

async function isXodoProcessRunning() {
    if (process.platform !== 'win32') return false;
    try {
        const res = await runExec('tasklist', ['/FI', 'IMAGENAME eq Xodo.exe', '/NH'], { timeout: 2000 });
        return /Xodo\.exe/i.test(String(res?.stdout || res || ''));
    } catch {
        return false;
    }
}

function findMatchingXodoOpenDoc(pdfPath) {
    if (!pdfPath) return null;
    try {
        const normTarget = normalizeText(pdfPath);
        return readXodoOpenDocuments().find(d => d.originalPath && normalizeText(d.originalPath) === normTarget) || null;
    } catch {
        return null;
    }
}

async function closeXodoForPdfWrite(pdfPath) {
    if (process.platform !== 'win32') return { closed: false, newerCopyPath: '' };
    let newerCopyPath = '';
    try {
        await triggerAutoSavePdfViewer(pdfPath);
    } catch { /* ignore */ }

    try {
        const srcStat = fs.existsSync(pdfPath) ? fs.statSync(pdfPath) : null;
        const openDoc = findMatchingXodoOpenDoc(pdfPath);
        if (openDoc && openDoc.openCopyPath && fs.existsSync(openDoc.openCopyPath)) {
            const copyStat = fs.statSync(openDoc.openCopyPath);
            if (!srcStat || copyStat.mtimeMs > srcStat.mtimeMs + 500) {
                newerCopyPath = openDoc.openCopyPath;
            }
        }
    } catch { /* ignore */ }

    const psClose = [
        '$procs = Get-Process -Name "Xodo" -ErrorAction SilentlyContinue',
        'if ($procs) {',
        '  foreach ($p in $procs) { try { if ($p.MainWindowHandle -ne 0) { $null = $p.CloseMainWindow() } } catch {} }',
        '  $deadline = (Get-Date).AddMilliseconds(1800)',
        '  while ((Get-Date) -lt $deadline) {',
        '    if (-not (Get-Process -Name "Xodo" -ErrorAction SilentlyContinue)) { Write-Output "CLOSED"; exit 0 }',
        '    Start-Sleep -Milliseconds 120',
        '  }',
        '  Get-Process -Name "Xodo" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue',
        '  Start-Sleep -Milliseconds 350',
        '  Write-Output "KILLED"',
        '} else {',
        '  Write-Output "NOT_RUNNING"',
        '}',
    ].join('\n');
    const encoded = Buffer.from(psClose, 'utf16le').toString('base64');
    const out = await runExec('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], { timeout: 6000 });
    const outStr = String(out?.stdout || out || '').trim();
    const closed = outStr.includes('CLOSED') || outStr.includes('KILLED');
    if (closed) {
        await new Promise((r) => setTimeout(r, 250));
    }
    return { closed, newerCopyPath };
}

async function waitForFileWritable(filePath, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const fd = fs.openSync(filePath, 'r+');
            fs.closeSync(fd);
            return true;
        } catch {
            await new Promise((r) => setTimeout(r, 150));
        }
    }
    return false;
}

async function executePdfUpdateWithXodoSync(pdfPath, mutateBytesFn) {
    const {
        writeFileAtomicallyWithRetry,
        isFileLockError,
    } = loadLiveCore('./core/pdf-bookmark-editor');

    let xodoClosed = false;
    let sourceToRead = pdfPath;
    const openDoc = findMatchingXodoOpenDoc(pdfPath);
    const xodoCopyPath = (openDoc && openDoc.openCopyPath && fs.existsSync(openDoc.openCopyPath))
        ? openDoc.openCopyPath
        : '';

    const running = await isXodoProcessRunning();
    if (running && openDoc) {
        const closeRes = await closeXodoForPdfWrite(pdfPath);
        xodoClosed = Boolean(closeRes.closed);
        if (closeRes.newerCopyPath && fs.existsSync(closeRes.newerCopyPath)) {
            sourceToRead = closeRes.newerCopyPath;
        }
        await waitForFileWritable(pdfPath, 2000);
        if (xodoCopyPath) {
            await waitForFileWritable(xodoCopyPath, 1500);
        }
    } else if (xodoCopyPath) {
        try {
            const srcStat = fs.statSync(pdfPath);
            const copyStat = fs.statSync(xodoCopyPath);
            if (copyStat.mtimeMs > srcStat.mtimeMs + 500) {
                sourceToRead = xodoCopyPath;
            }
        } catch { /* ignore */ }
    }

    const runOnce = async (readPath) => {
        const bytes = fs.readFileSync(readPath);
        const editRes = await mutateBytesFn(bytes);
        if (!editRes || !editRes.ok || !editRes.updatedBytes) {
            return { ...editRes, wrote: false };
        }
        const writeRes = writeFileAtomicallyWithRetry(pdfPath, editRes.updatedBytes);

        let syncedCopy = false;
        if (xodoCopyPath && normalizeText(xodoCopyPath) !== normalizeText(pdfPath) && fs.existsSync(xodoCopyPath)) {
            let origCopyStat = null;
            try { origCopyStat = fs.statSync(xodoCopyPath); } catch { /* ignore */ }
            writeFileAtomicallyWithRetry(xodoCopyPath, editRes.updatedBytes);
            // Restore the shadow copy's original mtime so Xodo does NOT think it has unsaved changes
            // (which would otherwise trigger the "Conflicting Documents" dialog on reopen).
            if (origCopyStat) {
                try { fs.utimesSync(xodoCopyPath, origCopyStat.atime, origCopyStat.mtime); } catch { /* ignore */ }
            }
            syncedCopy = true;
        }

        return {
            ...editRes,
            updatedBytes: undefined,
            wrote: true,
            mtimeMs: writeRes.mtimeMs,
            size: writeRes.size,
            sourcePdfPath: pdfPath,
            xodoCopySynced: syncedCopy,
        };
    };

    let result;
    try {
        result = await runOnce(sourceToRead);
    } catch (err) {
        if (!xodoClosed && isFileLockError(err) && (await isXodoProcessRunning())) {
            const closeRes = await closeXodoForPdfWrite(pdfPath);
            xodoClosed = Boolean(closeRes.closed);
            const retryRead = (closeRes.newerCopyPath && fs.existsSync(closeRes.newerCopyPath))
                ? closeRes.newerCopyPath
                : pdfPath;
            await waitForFileWritable(pdfPath, 2000);
            if (xodoCopyPath) await waitForFileWritable(xodoCopyPath, 1500);
            result = await runOnce(retryRead);
        } else {
            throw err;
        }
    }

    if (result?.wrote) {
        try {
            ensureTrackerPdfRenderer().invalidatePdf(pdfPath);
            if (xodoCopyPath) ensureTrackerPdfRenderer().invalidatePdf(xodoCopyPath);
        } catch { /* ignore */ }
    }

    return { ...result, xodoClosed };
}

ipcMain.handle('tracker:update-bookmark', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', error: 'لم يتم العثور على ملف PDF للطالب' };
    }

    const outlineIndex = Number(payload?.outlineIndex);
    const expectedTitle = payload?.expectedTitle;
    const hasTargetPage = payload?.targetStdPage !== undefined && payload?.targetStdPage !== null && Number.isFinite(Number(payload?.targetStdPage));
    const targetStdPage = hasTargetPage
        ? Math.max(1, Math.min(604, Math.trunc(Number(payload.targetStdPage) || 1)))
        : undefined;
    const newTitle = typeof payload?.newTitle === 'string' ? payload.newTitle : undefined;
    const {
        updateBookmarkTargetInPdfBytes,
        isFileLockError,
    } = loadLiveCore('./core/pdf-bookmark-editor');

    try {
        const result = await executePdfUpdateWithXodoSync(pdfPath, (bytes) =>
            updateBookmarkTargetInPdfBytes(bytes, {
                outlineIndex,
                expectedTitle,
                targetStdPage,
                newTitle,
            })
        );
        if (!result.ok) {
            return {
                ok: false,
                reason: result.reason,
                error: result.reason === 'BOOKMARK_NOT_FOUND'
                    ? 'تعذر العثور على العلامة داخل ملف PDF'
                    : 'تعذر تحديث العلامة المرجعية',
            };
        }
        return result;
    } catch (err) {
        return {
            ok: false,
            reason: err?.code || 'UPDATE_FAILED',
            error: isFileLockError(err)
                ? 'الملف مقفول من برنامج آخر، أغلقه ثم حاول مرة أخرى'
                : (err?.message || 'تعذر حفظ تعديل العلامة المرجعية'),
        };
    }
});

ipcMain.handle('tracker:save-annotations', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', error: 'لم يتم العثور على ملف PDF للطالب' };
    }
    const annotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
    if (annotations.length === 0) {
        return { ok: true, written: 0 };
    }
    const { addCustomAnnotationsToPdfBytes } = loadLiveCore('./core/pdf-custom-annotator');
    const { isFileLockError } = loadLiveCore('./core/pdf-bookmark-editor');
    try {
        const result = await executePdfUpdateWithXodoSync(pdfPath, (bytes) =>
            addCustomAnnotationsToPdfBytes(bytes, annotations)
        );
        if (!result.ok) {
            return { ok: false, reason: result.reason, error: 'تعذر حفظ العلامات في ملف PDF' };
        }
        return result;
    } catch (err) {
        return {
            ok: false,
            reason: err?.code || 'ANNOT_SAVE_FAILED',
            error: isFileLockError(err)
                ? 'الملف مقفول من برنامج آخر، أغلقه ثم حاول مرة أخرى'
                : (err?.message || 'تعذر حفظ العلامات في ملف PDF'),
        };
    }
});

ipcMain.handle('tracker:list-page-annotations', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', annotations: [] };
    }
    const stdPage = Math.max(1, Math.min(604, Math.trunc(Number(payload?.page) || 1)));
    const { listPageAnnotationsFromPdfBytes } = loadLiveCore('./core/pdf-custom-annotator');
    try {
        const readablePath = resolveLatestPdfCopyForReading(pdfPath);
        const targetPath = (readablePath && fs.existsSync(readablePath)) ? readablePath : pdfPath;
        const bytes = fs.readFileSync(targetPath);
        return await listPageAnnotationsFromPdfBytes(bytes, stdPage);
    } catch (err) {
        return { ok: false, reason: err?.message || 'LIST_ANNOTS_FAILED', annotations: [] };
    }
});

async function reopenPdfInXodoAtPage(pdfPath, targetStdPage = 1) {
    if (process.platform !== 'win32' || !pdfPath || !fs.existsSync(pdfPath)) {
        return { reopened: false };
    }
    const targetPage = Math.max(1, Math.min(604, Math.trunc(Number(targetStdPage) || 1)));
    try {
        await shell.openPath(pdfPath);
        // Wait for Xodo window to appear and load the PDF tab, then jump to targetPage
        const psScript = [
            "Add-Type -AssemblyName System.Windows.Forms, UIAutomationClient, UIAutomationTypes",
            "Add-Type @'",
            "using System;",
            "using System.Text;",
            "using System.Runtime.InteropServices;",
            "public class XodoReopenWin {",
            "  public struct POINT { public int X; public int Y; }",
            "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
            "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);",
            "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
            "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
            "  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);",
            "  [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out POINT lpPoint);",
            "  [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y);",
            "  [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);",
            "  [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);",
            "  public static IntPtr FindXodo() {",
            "    IntPtr found = IntPtr.Zero;",
            "    EnumWindows((h, l) => {",
            "      if (!IsWindowVisible(h)) return true;",
            "      var sb = new StringBuilder(512);",
            "      GetWindowText(h, sb, 512);",
            "      string t = sb.ToString();",
            "      if (t.IndexOf(\"Xodo\", StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }",
            "      uint pid = 0; GetWindowThreadProcessId(h, out pid);",
            "      try {",
            "        var p = System.Diagnostics.Process.GetProcessById((int)pid);",
            "        if (p.ProcessName.IndexOf(\"Xodo\", StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }",
            "      } catch {}",
            "      return true;",
            "    }, IntPtr.Zero);",
            "    return found;",
            "  }",
            "  public static void SendCtrlG() {",
            "    keybd_event(0x11, 0, 0, UIntPtr.Zero);",
            "    keybd_event(0x47, 0, 0, UIntPtr.Zero);",
            "    keybd_event(0x47, 0, 2, UIntPtr.Zero);",
            "    keybd_event(0x11, 0, 2, UIntPtr.Zero);",
            "  }",
            "}",
            "'@",
            "$hwnd = [IntPtr]::Zero",
            "$deadline = (Get-Date).AddMilliseconds(4500)",
            "while ((Get-Date) -lt $deadline) {",
            "  $hwnd = [XodoReopenWin]::FindXodo()",
            "  if ($hwnd -ne [IntPtr]::Zero) { break }",
            "  Start-Sleep -Milliseconds 180",
            "}",
            "if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'NO_XODO'; exit 0 }",
            "Start-Sleep -Milliseconds 750",
            "if ([XodoReopenWin]::IsIconic($hwnd)) { [XodoReopenWin]::ShowWindow($hwnd, 9) | Out-Null }",
            "[XodoReopenWin]::SetForegroundWindow($hwnd) | Out-Null",
            "Start-Sleep -Milliseconds 180",
            "$uia = [System.Windows.Automation.AutomationElement]",
            "$rootEl = $uia::FromHandle($hwnd)",
            "$pdfPage = " + targetPage,
            "try {",
            "  $totCond = New-Object System.Windows.Automation.PropertyCondition($uia::AutomationIdProperty, 'TotalPagesTextBox')",
            "  $totEl = $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $totCond)",
            "  if ($totEl) {",
            "    $totVal = 0",
            "    if ([int]::TryParse(($totEl.Current.Name -replace '[^0-9]', ''), [ref]$totVal)) {",
            "      if ($totVal -ge 618 -and $totVal -le 625 -and $pdfPage -eq 1) { $pdfPage = 2 }",
            "      elseif ($totVal -eq 605) { $pdfPage = $pdfPage + 1 }",
            "    }",
            "  }",
            "} catch {}",
            "$clickedBox = $false",
            "try {",
            "  $cpCond = New-Object System.Windows.Automation.PropertyCondition($uia::AutomationIdProperty, 'CurrentPageTextBlock')",
            "  $cpEl = $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cpCond)",
            "  if ($cpEl -and -not $cpEl.Current.IsOffscreen) {",
            "    $r = $cpEl.Current.BoundingRectangle",
            "    if ($r.Width -gt 2 -and $r.Height -gt 2) {",
            "      $cx = [int]($r.X + $r.Width / 2)",
            "      $cy = [int]($r.Y + $r.Height / 2)",
            "      $pt = New-Object XodoReopenWin+POINT",
            "      [XodoReopenWin]::GetCursorPos([ref]$pt) | Out-Null",
            "      [XodoReopenWin]::SetCursorPos($cx, $cy) | Out-Null",
            "      [XodoReopenWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)",
            "      [XodoReopenWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)",
            "      Start-Sleep -Milliseconds 180",
            "      [XodoReopenWin]::SetCursorPos($pt.X, $pt.Y) | Out-Null",
            "      $clickedBox = $true",
            "    }",
            "  }",
            "} catch {}",
            "if (-not $clickedBox) {",
            "  [XodoReopenWin]::SendCtrlG()",
            "  Start-Sleep -Milliseconds 180",
            "}",
            "[System.Windows.Forms.SendKeys]::SendWait('{HOME}+{END}{BACKSPACE}')",
            "Start-Sleep -Milliseconds 60",
            "[System.Windows.Forms.SendKeys]::SendWait(\"$pdfPage\")",
            "Start-Sleep -Milliseconds 80",
            "[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')",
            "Write-Output \"REOPENED:$pdfPage\"",
        ].join('\n');

        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        const out = await runExec('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], { timeout: 10000 });
        const stdout = String(out?.stdout || '').trim();
        return { reopened: stdout.includes('REOPENED:') };
    } catch {
        return { reopened: false };
    }
}

ipcMain.handle('tracker:save-all-changes', async (_event, payload = {}) => {
    const explicitPath = String(payload?.sourcePdfPath || '').trim();
    const pdfPath = (explicitPath && fs.existsSync(explicitPath))
        ? explicitPath
        : await resolveCurrentStudentPdfPath();
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { ok: false, reason: 'NO_PDF', error: 'لم يتم العثور على ملف PDF للطالب' };
    }

    const annotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
    const annotationDeletions = Array.isArray(payload?.annotationDeletions) ? payload.annotationDeletions : [];
    const bookmarkUpdates = Array.isArray(payload?.bookmarkUpdates) ? payload.bookmarkUpdates : [];
    const reopenXodo = Boolean(payload?.reopenXodo);
    const reopenPage = Number(payload?.reopenPage) || 1;
    if (annotations.length === 0 && annotationDeletions.length === 0 && bookmarkUpdates.length === 0) {
        return { ok: true, bookmarksUpdated: 0, annotationsDeleted: 0, annotationsWritten: 0 };
    }

    const { updateBookmarkTargetInPdfBytes, isFileLockError } = loadLiveCore('./core/pdf-bookmark-editor');
    const { addCustomAnnotationsToPdfBytes, deleteAnnotationsFromPdfBytes } = loadLiveCore('./core/pdf-custom-annotator');

    try {
        const result = await executePdfUpdateWithXodoSync(pdfPath, async (initialBytes) => {
            let currentBytes = initialBytes;
            let bookmarksUpdated = 0;
            let annotationsDeleted = 0;
            let annotationsWritten = 0;
            const updatedBookmarks = [];

            for (const bm of bookmarkUpdates) {
                if (!bm || typeof bm !== 'object') continue;
                const hasTargetPage = bm.targetStdPage !== undefined && bm.targetStdPage !== null && Number.isFinite(Number(bm.targetStdPage));
                const bmRes = await updateBookmarkTargetInPdfBytes(currentBytes, {
                    outlineIndex: Number(bm.outlineIndex),
                    expectedTitle: bm.expectedTitle,
                    targetStdPage: hasTargetPage ? Math.max(1, Math.min(604, Math.trunc(Number(bm.targetStdPage) || 1))) : undefined,
                    newTitle: typeof bm.newTitle === 'string' ? bm.newTitle : undefined,
                });
                if (bmRes?.ok && bmRes.updatedBytes) {
                    currentBytes = bmRes.updatedBytes;
                    bookmarksUpdated++;
                    updatedBookmarks.push({
                        outlineIndex: bmRes.outlineIndex,
                        title: bmRes.title,
                        stdPage: bmRes.stdPage,
                        pdfPage: bmRes.pdfPage,
                    });
                }
            }

            // Delete existing annotations BEFORE adding new ones so existing indices never shift.
            if (annotationDeletions.length > 0) {
                const delRes = await deleteAnnotationsFromPdfBytes(currentBytes, annotationDeletions);
                if (delRes?.ok && delRes.updatedBytes) {
                    currentBytes = delRes.updatedBytes;
                    annotationsDeleted = delRes.deleted || 0;
                }
            }

            if (annotations.length > 0) {
                const anRes = await addCustomAnnotationsToPdfBytes(currentBytes, annotations);
                if (anRes?.ok && anRes.updatedBytes) {
                    currentBytes = anRes.updatedBytes;
                    annotationsWritten = anRes.written || 0;
                }
            }

            if (bookmarksUpdated === 0 && annotationsDeleted === 0 && annotationsWritten === 0) {
                return { ok: true, bookmarksUpdated: 0, annotationsDeleted: 0, annotationsWritten: 0, updatedBookmarks, updatedBytes: null };
            }

            return {
                ok: true,
                bookmarksUpdated,
                annotationsDeleted,
                annotationsWritten,
                updatedBookmarks,
                updatedBytes: currentBytes,
            };
        });

        let xodoReopened = false;
        if (result?.ok && reopenXodo) {
            const reopenRes = await reopenPdfInXodoAtPage(pdfPath, reopenPage);
            xodoReopened = Boolean(reopenRes?.reopened);
        }

        return { ...result, xodoReopened };
    } catch (err) {
        return {
            ok: false,
            reason: err?.code || 'SAVE_ALL_FAILED',
            error: isFileLockError(err)
                ? 'الملف مقفول من برنامج آخر، أغلقه ثم حاول مرة أخرى'
                : (err?.message || 'تعذر حفظ التعديلات في ملف PDF'),
        };
    }
});

ipcMain.handle('tracker:set-surah', async (_event, surah) => {
    return trackerController ? trackerController.setManualSurah(surah) : null;
});

ipcMain.handle('tracker:set-page', async (_event, page) => {
    return trackerController ? trackerController.setManualPage(page) : null;
});

ipcMain.handle('tracker:jump-word', async (_event, flatIdx) => {
    return trackerController ? trackerController.jumpToWord(flatIdx) : null;
});

ipcMain.handle('tracker:set-auto', async () => {
    return trackerController ? trackerController.setAutoDetect() : null;
});

ipcMain.handle('tracker:search-local', async (_event, centerPage) => {
    return trackerController ? trackerController.searchLocalWindow(centerPage) : null;
});

ipcMain.handle('tracker:prime-bookmark', async (_event, page) => {
    return trackerController ? trackerController.primeBookmarkPage(page) : null;
});

ipcMain.handle('tracker:search-quran', async (_event, payload) => {
    const query = typeof payload === 'string' ? payload : payload?.query;
    const opts = typeof payload === 'object' && payload ? payload : {};
    return trackerController ? trackerController.searchQuran(query, opts) : { ok: false, results: [] };
});

ipcMain.handle('tracker:dismiss-mistake', (_event, mistakeId) => {
    return trackerController ? trackerController.dismissMistake(mistakeId) : false;
});

ipcMain.handle('tracker:open-replay', () => {
    summonReplayHud();
    return { ok: true };
});

ipcMain.handle('tracker:set-click-through', (_event, enabled) => {
    trackerClickThrough = Boolean(enabled);
    applyTrackerClickThrough(trackerClickThrough, false);
    updateTrayMenu();
    return { ok: true, clickThrough: trackerClickThrough };
});

ipcMain.on('tracker:temp-mouse-capture', (_event, allowInteraction) => {
    if (!trackerClickThrough) return;
    applyTrackerClickThrough(!allowInteraction, false);
});

ipcMain.handle('tracker:open-in-xodo', async (_event, pageNum, opts = {}) => {
    const snapPage = trackerController?.getSnapshotState?.()?.position?.page;
    const targetPage = Math.max(1, Math.min(604, Math.trunc(Number(pageNum) || Number(snapPage) || 1)));
    const keepFocus = Boolean(opts?.keepFocus);

    if (process.platform !== 'win32') {
        if (lastActiveStudent?.sourcePdfPath && fs.existsSync(lastActiveStudent.sourcePdfPath)) {
            await shell.openPath(lastActiveStudent.sourcePdfPath);
            return { ok: true, page: targetPage };
        }
        return { ok: false, error: 'مدعوم حالياً على ويندوز' };
    }

    const focusAndJumpInXodo = async () => {
        const psScript = [
            "Add-Type -AssemblyName System.Windows.Forms, UIAutomationClient, UIAutomationTypes",
            "Add-Type @'",
            "using System;",
            "using System.Text;",
            "using System.Runtime.InteropServices;",
            "public class XodoJumpWin {",
            "  public struct POINT { public int X; public int Y; }",
            "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
            "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);",
            "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
            "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
            "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
            "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
            "  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);",
            "  [DllImport(\"user32.dll\")] public static extern bool GetCursorPos(out POINT lpPoint);",
            "  [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int X, int Y);",
            "  [DllImport(\"user32.dll\")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);",
            "  [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);",
            "  public static IntPtr FindXodo() {",
            "    IntPtr found = IntPtr.Zero;",
            "    EnumWindows((h, l) => {",
            "      if (!IsWindowVisible(h)) return true;",
            "      var sb = new StringBuilder(512);",
            "      GetWindowText(h, sb, 512);",
            "      string t = sb.ToString();",
            "      if (t.IndexOf(\"Xodo\", StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }",
            "      uint pid = 0; GetWindowThreadProcessId(h, out pid);",
            "      try {",
            "        var p = System.Diagnostics.Process.GetProcessById((int)pid);",
            "        if (p.ProcessName.IndexOf(\"Xodo\", StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }",
            "      } catch {}",
            "      return true;",
            "    }, IntPtr.Zero);",
            "    return found;",
            "  }",
            "  public static void SendCtrlG() {",
            "    keybd_event(0x11, 0, 0, UIntPtr.Zero);",
            "    keybd_event(0x47, 0, 0, UIntPtr.Zero);",
            "    keybd_event(0x47, 0, 2, UIntPtr.Zero);",
            "    keybd_event(0x11, 0, 2, UIntPtr.Zero);",
            "  }",
            "}",
            "'@",
            "$hwnd = [XodoJumpWin]::FindXodo()",
            "if ($hwnd -eq [IntPtr]::Zero) { Write-Output 'NO_XODO'; exit 0 }",
            (keepFocus ? "$prevHwnd = [XodoJumpWin]::GetForegroundWindow()" : "$prevHwnd = [IntPtr]::Zero"),
            "if ([XodoJumpWin]::IsIconic($hwnd)) { [XodoJumpWin]::ShowWindow($hwnd, 9) | Out-Null }",
            "[XodoJumpWin]::SetForegroundWindow($hwnd) | Out-Null",
            "Start-Sleep -Milliseconds 160",
            "$uia = [System.Windows.Automation.AutomationElement]",
            "$rootEl = $uia::FromHandle($hwnd)",
            "$pdfPage = " + targetPage,
            "try {",
            "  $totCond = New-Object System.Windows.Automation.PropertyCondition($uia::AutomationIdProperty, 'TotalPagesTextBox')",
            "  $totEl = $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $totCond)",
            "  if ($totEl) {",
            "    $totVal = 0",
            "    if ([int]::TryParse(($totEl.Current.Name -replace '[^0-9]', ''), [ref]$totVal)) {",
            "      if ($totVal -ge 618 -and $totVal -le 625 -and $pdfPage -eq 1) { $pdfPage = 2 }",
            "    }",
            "  }",
            "} catch {}",
            "$clickedBox = $false",
            "try {",
            "  $cpCond = New-Object System.Windows.Automation.PropertyCondition($uia::AutomationIdProperty, 'CurrentPageTextBlock')",
            "  $cpEl = $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cpCond)",
            "  if ($cpEl -and -not $cpEl.Current.IsOffscreen) {",
            "    $r = $cpEl.Current.BoundingRectangle",
            "    if ($r.Width -gt 2 -and $r.Height -gt 2) {",
            "      $cx = [int]($r.X + $r.Width / 2)",
            "      $cy = [int]($r.Y + $r.Height / 2)",
            "      $pt = New-Object XodoJumpWin+POINT",
            "      [XodoJumpWin]::GetCursorPos([ref]$pt) | Out-Null",
            "      [XodoJumpWin]::SetCursorPos($cx, $cy) | Out-Null",
            "      [XodoJumpWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)",
            "      [XodoJumpWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)",
            "      Start-Sleep -Milliseconds 180",
            "      [XodoJumpWin]::SetCursorPos($pt.X, $pt.Y) | Out-Null",
            "      $clickedBox = $true",
            "    }",
            "  }",
            "} catch {}",
            "if (-not $clickedBox) {",
            "  [XodoJumpWin]::SendCtrlG()",
            "  Start-Sleep -Milliseconds 180",
            "}",
            "[System.Windows.Forms.SendKeys]::SendWait('{HOME}+{END}{BACKSPACE}')",
            "Start-Sleep -Milliseconds 60",
            "[System.Windows.Forms.SendKeys]::SendWait(\"$pdfPage\")",
            "Start-Sleep -Milliseconds 80",
            "[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')",
            (keepFocus ? "Start-Sleep -Milliseconds 90\nif ($prevHwnd -ne [IntPtr]::Zero -and $prevHwnd -ne $hwnd) { [XodoJumpWin]::SetForegroundWindow($prevHwnd) | Out-Null }" : ""),
            "Write-Output \"JUMPED:$pdfPage\"",
        ].join('\n');

        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        const out = await runExec('powershell', ['-NoProfile', '-STA', '-EncodedCommand', encoded]);
        return String(out || '').trim();
    };

    try {
        let res = await focusAndJumpInXodo();
        if (res.includes('NO_XODO') && lastActiveStudent?.sourcePdfPath && fs.existsSync(lastActiveStudent.sourcePdfPath)) {
            await shell.openPath(lastActiveStudent.sourcePdfPath);
            await new Promise(r => setTimeout(r, 1800));
            res = await focusAndJumpInXodo();
        }
        if (res.includes('JUMPED')) {
            return { ok: true, page: targetPage };
        }
        return { ok: false, error: 'لم يتم العثور على نافذة Xodo مفتوحة' };
    } catch (err) {
        return { ok: false, error: err?.message || 'تعذر فتح الصفحة في Xodo' };
    }
});

ipcMain.handle('tracker:resize-start', (_event, { corner = 'bottom-right' } = {}) => {
    if (!trackerWindow || trackerWindow.isDestroyed()) return { ok: false };
    const b = trackerWindow.getBounds();
    const area = (screen.getDisplayMatching(b)?.workArea) || screen.getPrimaryDisplay().workArea;
    const validCorner = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(corner)
        ? corner
        : 'bottom-right';
    const isLeft = validCorner.endsWith('left');
    const isTop = validCorner.startsWith('top');
    trackerResizeSession = {
        corner: validCorner,
        area,
        anchorX: isLeft ? (b.x + b.width) : b.x,
        anchorY: isTop ? (b.y + b.height) : b.y,
    };
    try { trackerWindow.setAspectRatio(0); } catch { /* ignore */ }
    return { ok: true };
});

ipcMain.on('tracker:resize-move', () => {
    if (!trackerResizeSession || !trackerWindow || trackerWindow.isDestroyed()) return;
    const { corner, area, anchorX, anchorY } = trackerResizeSession;
    const isLeft = corner.endsWith('left');
    const isTop = corner.startsWith('top');
    const cursor = screen.getCursorScreenPoint();
    const rawW = isLeft ? (anchorX - cursor.x) : (cursor.x - anchorX);
    const rawH = isTop ? (anchorY - cursor.y) : (cursor.y - anchorY);
    const desiredW = Math.max(rawW, rawH * TRACKER_ASPECT_RATIO);

    const maxByArea = Math.min(area.width - 16, Math.round((area.height - 16) * TRACKER_ASPECT_RATIO));
    const maxByAnchorX = isLeft
        ? (anchorX - area.x)
        : (area.x + area.width - anchorX);
    const maxByAnchorY = Math.round((isTop ? (anchorY - area.y) : (area.y + area.height - anchorY)) * TRACKER_ASPECT_RATIO);
    const maxW = Math.max(320, Math.min(maxByArea, maxByAnchorX, maxByAnchorY));
    const clampedW = Math.max(320, Math.min(Math.round(desiredW), maxW));
    const clampedH = Math.round(clampedW / TRACKER_ASPECT_RATIO);

    const nextX = isLeft
        ? Math.max(area.x, anchorX - clampedW)
        : Math.min(anchorX, area.x + area.width - clampedW);
    const nextY = isTop
        ? Math.max(area.y, anchorY - clampedH)
        : Math.min(anchorY, area.y + area.height - clampedH);
    trackerWindow.setBounds({ x: nextX, y: nextY, width: clampedW, height: clampedH });
});

ipcMain.handle('tracker:resize-end', () => {
    trackerResizeSession = null;
    return { ok: true };
});

ipcMain.handle('tracker:set-size', (_event, { width, anchorRight } = {}) => {
    if (!trackerWindow || trackerWindow.isDestroyed()) return { ok: false };
    const b = trackerWindow.getBounds();
    const area = (screen.getDisplayMatching(b)?.workArea) || screen.getPrimaryDisplay().workArea;
    const maxW = Math.min(area.width - 20, Math.round((area.height - 20) * TRACKER_ASPECT_RATIO));
    const clampedW = Math.max(320, Math.min(Math.round(Number(width) || 460), maxW));
    const clampedH = Math.round(clampedW / TRACKER_ASPECT_RATIO);
    let nextX = anchorRight ? (b.x + b.width - clampedW) : b.x;
    nextX = Math.max(area.x, Math.min(nextX, area.x + area.width - clampedW));
    const nextY = Math.max(area.y, Math.min(b.y, area.y + area.height - clampedH));
    trackerWindow.setBounds({ x: nextX, y: nextY, width: clampedW, height: clampedH });
    return { ok: true, width: clampedW, height: clampedH };
});

ipcMain.on('tracker:fallback-audio', (_event, pcmBytes) => {
    if (trackerController && trackerController.isActive()) {
        trackerController.pushAudioChunk(pcmBytes);
    }
});

ipcMain.handle('hud:list-students', () => {
    const store = loadLiveCore('./core/session-store');
    const students = store.getQuranTrackerStudents();
    const shortcuts = store.readShortcutMushafs();
    return students.map(s => {
        const normStudent = store.normalizeText(s.name);
        const foundShortcut = shortcuts.find(sc => store.normalizeText(sc.parentFolder) === normStudent);
        return {
            id: s.id,
            name: s.name,
            academy: s.academy || '',
            sourcePdfPath: foundShortcut && fs.existsSync(foundShortcut.localPath) ? foundShortcut.localPath : '',
        };
    });
});

ipcMain.handle('hud:detect-active-student', async () => {
    const detected = await detectActivePdfApp();
    if (!detected) return { detected: null };
    const store = loadLiveCore('./core/session-store');
    const match = store.matchWindowTitleToStudent(detected.title, detected.filePath);
    if (match?.sourcePdfPath) lastKnownDetectedPdf = match.sourcePdfPath;
    if (match?.studentName) {
        lastActiveStudent = {
            id: match.studentId || '',
            name: match.studentName,
            sourcePdfPath: match.sourcePdfPath || '',
        };
        trackerController?.updateStudent(lastActiveStudent);
    }
    return { detected: match, foreground: detected.foreground, rawTitle: detected.title };
});

ipcMain.handle('session:load-or-create', (_event, payload) => {
    const store = loadLiveCore('./core/session-store');
    if (payload?.studentName && payload.studentName !== 'في انتظار فتح مصحف...') {
        lastActiveStudent = {
            id: payload.studentId || '',
            name: payload.studentName,
            sourcePdfPath: payload.sourcePdfPath || lastKnownDetectedPdf || '',
        };
        trackerController?.updateStudent(lastActiveStudent);
    }
    return store.loadOrCreateSession({
        studentId: payload?.studentId || '',
        studentName: payload?.studentName || 'طالب بدون اسم',
        sourcePdfPath: payload?.sourcePdfPath || lastKnownDetectedPdf || '',
        dateStr: payload?.dateStr || store.getTodayDateStr(),
    });
});

ipcMain.handle('session:add-clip', (_event, { sessionKey, audioBytes, ext, startedAt, endedAt, durationMs }) => {
    return loadLiveCore('./core/session-store').addAudioClipToSession(sessionKey, {
        buffer: Buffer.from(audioBytes),
        ext: ext || 'mp3',
        startedAt,
        endedAt,
        durationMs,
    });
});

ipcMain.handle('session:remove-clip', (_event, { sessionKey, clipId }) => {
    return loadLiveCore('./core/session-store').removeClipFromSession(sessionKey, clipId || null);
});

ipcMain.handle('session:redo-clip', (_event, { sessionKey }) => {
    return loadLiveCore('./core/session-store').redoClipInSession(sessionKey);
});

ipcMain.handle('session:update-pin', (_event, { sessionKey, clipId, pdfPage, xPercent, yPercent }) => {
    return loadLiveCore('./core/session-store').updateClipManualPin(sessionKey, clipId, { pdfPage, xPercent, yPercent });
});

ipcMain.handle('session:match-annotations', async (_event, { sessionKey, sourcePdfPath, autoSave }) => {
    const store = loadLiveCore('./core/session-store');
    const matcher = loadLiveCore('./core/annotation-matcher');
    const session = (sessionKey ? store.loadSession(sessionKey) : null) || store.loadOrCreateSession({});
    const pdfPath = sourcePdfPath || session.sourcePdfPath;
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { success: false, error: 'لم يتم العثور على ملف PDF مصحف الطالب.', markers: [], unmatchedClips: session.clips || [] };
    }
    if (pdfPath && session.sourcePdfPath !== pdfPath) {
        session.sourcePdfPath = pdfPath;
        store.saveSession(session);
    }
    try {
        if (autoSave) {
            await triggerAutoSavePdfViewer(pdfPath, session.lastRecordedAt);
        }
        const readablePdfPath = store.resolveLatestPdfCopyForReading(pdfPath);
        const bytes = fs.readFileSync(readablePdfPath);
        const annotations = await matcher.extractPdfAnnotations(bytes);
        const { markers, unmatchedClips, unmatchedNewAnnotations } = matcher.matchClipsToAnnotations(session.clips || [], annotations, {
            sessionStartedAt: session.startedAt || 0,
        });
        const { sections, allPdfPages } = matcher.mergeReportAndAudioSections({
            reportSections: [],
            markers,
            unmatchedNewAnnotations,
        });
        const recentAnnotatedPages = [...annotations]
            .sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0))
            .map(a => a.pdfPage)
            .filter((p, idx, arr) => Number.isInteger(p) && arr.indexOf(p) === idx)
            .slice(0, 2);
        const suggestedPages = allPdfPages.length > 0
            ? allPdfPages
            : (recentAnnotatedPages.length > 0 ? recentAnnotatedPages : [1]);
        return {
            success: true,
            sourcePdfPath: readablePdfPath,
            markers,
            unmatchedClips,
            unmatchedNewAnnotations,
            sections,
            allPdfPages,
            suggestedPages,
        };
    } catch (err) {
        return {
            success: false,
            error: `تعذّر قراءة التظليلات من المصحف: ${err?.message || 'خطأ غير معروف'}`,
            sourcePdfPath: pdfPath,
            markers: [],
            unmatchedClips: session.clips || [],
            unmatchedNewAnnotations: [],
            sections: [],
            allPdfPages: [],
            suggestedPages: [1],
        };
    }
});

ipcMain.handle('session:render-pages', async (_event, { sourcePdfPath, pageNumbers, scale, recolorAnnotations }) => {
    try {
        const matcher = loadLiveCore('./core/annotation-matcher');
        const pub = loadLiveCore('./core/publisher');
        const pdfBytes = sourcePdfPath && fs.existsSync(sourcePdfPath)
            ? await matcher.prepareCorrectionPdfForRendering(fs.readFileSync(sourcePdfPath), recolorAnnotations, pageNumbers)
            : null;
        const images = await pub.renderPdfPagesToImages({
            BrowserWindow,
            pdfPath: sourcePdfPath,
            pdfBytes,
            pageNumbers,
            scale: scale || 1.55,
        });
        return { success: true, images };
    } catch (err) {
        return { success: false, error: err?.message || 'تعذّر عرض صفحات المصحف.', images: {} };
    }
});

ipcMain.handle('session:clip-data-url', (_event, { sessionKey, fileName }) => {
    return loadLiveCore('./core/session-store').readClipAudioDataUrl(sessionKey, fileName);
});

ipcMain.handle('session:export', async (_event, { sessionKey, sourcePdfPath, mode, language = 'ar', autoSave = true }) => {
    const store = loadLiveCore('./core/session-store');
    const matcher = loadLiveCore('./core/annotation-matcher');
    const pub = loadLiveCore('./core/publisher');
    const session = (sessionKey ? store.loadSession(sessionKey) : null) || store.loadOrCreateSession({});
    const pdfPath = sourcePdfPath || session.sourcePdfPath;
    if (!pdfPath || !fs.existsSync(pdfPath)) {
        return { success: false, error: 'ملف PDF الخاص بالطالب غير محدد أو غير موجود.' };
    }

    if (autoSave) {
        await triggerAutoSavePdfViewer(pdfPath, session.lastRecordedAt);
    }
    const readablePdfPath = store.resolveLatestPdfCopyForReading(pdfPath);
    const rawPdfBytes = fs.readFileSync(readablePdfPath);
    const annotations = await matcher.extractPdfAnnotations(rawPdfBytes);
    const { markers, unmatchedClips, unmatchedNewAnnotations } = matcher.matchClipsToAnnotations(session.clips || [], annotations, {
        sessionStartedAt: session.startedAt || 0,
    });

    if ((!session.clips || session.clips.length === 0) && (!unmatchedNewAnnotations || unmatchedNewAnnotations.length === 0)) {
        return { success: false, error: 'لا توجد أي تسجيلات صوتية أو تظليلات جديدة في الجلسة الحالية.' };
    }

    if ((session.clips || []).length > 0 && markers.length === 0) {
        return {
            success: false,
            needsManualReview: true,
            unmatchedClips,
            error: 'تعذّر مطابقة التسجيلات مع تظليل جديد في الملف. يرجى حفظ الملف أو تثبيت مواضع الصوت يدوياً.',
        };
    }

    const { sections, allPdfPages } = matcher.mergeReportAndAudioSections({
        reportSections: [],
        markers,
        unmatchedNewAnnotations,
    });
    const recoloredBytes = await matcher.prepareCorrectionPdfForRendering(rawPdfBytes, unmatchedNewAnnotations, allPdfPages);
    const renderedImages = await pub.renderPdfPagesToImages({
        BrowserWindow,
        pdfPath: readablePdfPath,
        pdfBytes: recoloredBytes,
        pageNumbers: allPdfPages,
        scale: 1.55,
    });

    const enrichedSections = sections.map(sec => ({
        ...sec,
        pages: sec.pages.map(p => ({
            pdfPage: p.pdfPage,
            imageDataUrl: renderedImages[String(p.pdfPage)]?.imageDataUrl || '',
            markers: p.markers.map(m => ({
                id: m.clipId,
                xPercent: m.xPercent,
                yPercent: m.yPercent,
                durationMs: m.durationMs || 0,
                audioDataUrl: store.readClipAudioDataUrl(sessionKey, m.audioFileName),
            })),
        })),
    }));

    if (mode === 'html') {
        const html = pub.buildInteractiveHtml({
            studentName: session.studentName,
            dateStr: session.dateStr,
            language,
            sections: enrichedSections,
        });
        const saved = pub.saveInteractiveHtmlFile({
            outputDir: OUTPUT_HTML_DIR,
            studentName: session.studentName,
            dateStr: session.dateStr,
            html,
            maxFilesToKeep: process.platform === 'darwin' ? 3 : null,
        });
        await copyFileToOsClipboard(saved.filePath);
        return {
            success: true,
            mode: 'html',
            filePath: saved.filePath,
            fileName: saved.fileName,
            unmatchedCount: unmatchedClips.length,
        };
    }

    const published = await pub.publishAudioSessionToCloud({
        studentId: session.studentId || '',
        studentName: session.studentName,
        dateStr: session.dateStr,
        language,
        sections: enrichedSections,
    });
    clipboard.writeText(published.url);
    return {
        success: true,
        mode: 'web_link',
        url: published.url,
        sessionId: published.sessionId,
        unmatchedCount: unmatchedClips.length,
    };
});

ipcMain.handle('hud:native-edit', (event, action) => {
    if (action === 'undo') event.sender.undo();
    else if (action === 'redo') event.sender.redo();
    return { ok: true };
});

ipcMain.handle('hud:open-output-folder', async () => {
    fs.mkdirSync(OUTPUT_HTML_DIR, { recursive: true });
    await shell.openPath(OUTPUT_HTML_DIR);
    return { ok: true };
});
