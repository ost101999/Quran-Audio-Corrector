const { contextBridge, ipcRenderer } = require('electron');

const modeArg = process.argv.find(a => a.startsWith('--hud-mode='));
const rawMode = modeArg ? modeArg.split('=')[1] : 'bar';
const initialMode = rawMode === 'pill' ? 'pill' : (rawMode === 'replay' ? 'replay' : 'bar');
const windowArg = process.argv.find(a => a.startsWith('--hud-window='));
const windowRole = windowArg && windowArg.split('=')[1] === 'tracker' ? 'tracker' : 'hud';

contextBridge.exposeInMainWorld('correctorAPI', {
    platform: process.platform,
    initialMode,
    windowRole,
    resize: (bounds) => ipcRenderer.invoke('hud:resize', bounds),
    snapEdge: () => ipcRenderer.invoke('hud:snap-edge'),
    getHudState: () => ipcRenderer.invoke('hud:get-state'),
    showContextMenu: () => ipcRenderer.invoke('hud:show-context-menu'),
    hideToTray: () => ipcRenderer.invoke('hud:hide-to-tray'),
    saveMic: (payload) => ipcRenderer.invoke('hud:save-mic', payload),
    saveCallSink: (payload) => ipcRenderer.invoke('hud:save-call-sink', payload),
    restoreAfterReplay: (payload) => ipcRenderer.invoke('hud:restore-after-replay', payload),
    getStudentAudioStatus: () => ipcRenderer.invoke('student-audio:get-status'),
    setReplayRouting: (payload) => ipcRenderer.invoke('student-audio:set-replay-routing', payload),
    onStudentAudioChunk: (cb) => {
        const handler = (_event, chunk) => cb(chunk);
        ipcRenderer.on('student-audio:chunk', handler);
        return () => ipcRenderer.removeListener('student-audio:chunk', handler);
    },
    onStudentAudioStatus: (cb) => {
        const handler = (_event, status) => cb(status);
        ipcRenderer.on('student-audio:status', handler);
        return () => ipcRenderer.removeListener('student-audio:status', handler);
    },
    trackerToggle: (payload) => ipcRenderer.invoke('tracker:toggle', payload),
    getTrackerState: () => ipcRenderer.invoke('tracker:get-state'),
    getTrackerSurahs: () => ipcRenderer.invoke('tracker:get-surahs'),
    getTrackerPage: (page) => ipcRenderer.invoke('tracker:get-page', page),
    getTrackerPdfPage: (payload) => ipcRenderer.invoke('tracker:get-pdf-page', payload),
    checkTrackerPdfFreshness: (payload) => ipcRenderer.invoke('tracker:check-pdf-freshness', payload),
    getTrackerBookmarks: (payload) => ipcRenderer.invoke('tracker:get-bookmarks', payload),
    updateTrackerBookmark: (payload) => ipcRenderer.invoke('tracker:update-bookmark', payload),
    saveTrackerAnnotations: (payload) => ipcRenderer.invoke('tracker:save-annotations', payload),
    listTrackerPageAnnotations: (payload) => ipcRenderer.invoke('tracker:list-page-annotations', payload),
    saveTrackerAllChanges: (payload) => ipcRenderer.invoke('tracker:save-all-changes', payload),
    trackerSetSurah: (surah) => ipcRenderer.invoke('tracker:set-surah', surah),
    trackerSetPage: (page) => ipcRenderer.invoke('tracker:set-page', page),
    trackerJumpToWord: (flatIdx) => ipcRenderer.invoke('tracker:jump-word', flatIdx),
    trackerSetAuto: () => ipcRenderer.invoke('tracker:set-auto'),
    trackerSearchLocal: (centerPage) => ipcRenderer.invoke('tracker:search-local', centerPage),
    trackerPrimeBookmark: (page) => ipcRenderer.invoke('tracker:prime-bookmark', page),
    trackerSearchQuran: (payload) => ipcRenderer.invoke('tracker:search-quran', payload),
    trackerDismissMistake: (mistakeId) => ipcRenderer.invoke('tracker:dismiss-mistake', mistakeId),
    trackerOpenReplay: () => ipcRenderer.invoke('tracker:open-replay'),
    trackerOpenInXodo: (page, opts) => ipcRenderer.invoke('tracker:open-in-xodo', page, opts),
    trackerSetClickThrough: (enabled) => ipcRenderer.invoke('tracker:set-click-through', enabled),
    trackerTempMouseCapture: (allow) => ipcRenderer.send('tracker:temp-mouse-capture', Boolean(allow)),
    onTrackerClickThroughChanged: (cb) => {
        const handler = (_event, enabled) => cb(Boolean(enabled));
        ipcRenderer.on('tracker:click-through-changed', handler);
        return () => ipcRenderer.removeListener('tracker:click-through-changed', handler);
    },
    onTrackerSummoned: (cb) => {
        const handler = () => cb();
        ipcRenderer.on('tracker:summoned', handler);
        return () => ipcRenderer.removeListener('tracker:summoned', handler);
    },
    onTrackerNavPage: (cb) => {
        const handler = (_event, delta) => cb(Number(delta) || 0);
        ipcRenderer.on('tracker:nav-page', handler);
        return () => ipcRenderer.removeListener('tracker:nav-page', handler);
    },
    trackerSetSize: (bounds) => ipcRenderer.invoke('tracker:set-size', bounds),
    trackerResizeStart: (payload) => ipcRenderer.invoke('tracker:resize-start', payload),
    trackerResizeMove: () => ipcRenderer.send('tracker:resize-move'),
    trackerResizeEnd: () => ipcRenderer.invoke('tracker:resize-end'),
    sendTrackerFallbackAudio: (pcmBytes) => ipcRenderer.send('tracker:fallback-audio', pcmBytes),
    onTrackerState: (cb) => {
        const handler = (_event, state) => cb(state);
        ipcRenderer.on('tracker:state', handler);
        return () => ipcRenderer.removeListener('tracker:state', handler);
    },
    onTrackerMistakeAlert: (cb) => {
        const handler = (_event, mistake) => cb(mistake);
        ipcRenderer.on('tracker:mistake-alert', handler);
        return () => ipcRenderer.removeListener('tracker:mistake-alert', handler);
    },
    onTrackerSaveResult: (cb) => {
        const handler = (_event, res) => cb(res);
        ipcRenderer.on('tracker:save-result', handler);
        return () => ipcRenderer.removeListener('tracker:save-result', handler);
    },
    listStudents: () => ipcRenderer.invoke('hud:list-students'),
    detectActiveStudent: () => ipcRenderer.invoke('hud:detect-active-student'),
    openOutputFolder: () => ipcRenderer.invoke('hud:open-output-folder'),
    loadOrCreateSession: (payload) => ipcRenderer.invoke('session:load-or-create', payload),
    addClip: (payload) => ipcRenderer.invoke('session:add-clip', payload),
    removeClip: (payload) => ipcRenderer.invoke('session:remove-clip', payload),
    redoClip: (payload) => ipcRenderer.invoke('session:redo-clip', payload),
    updatePin: (payload) => ipcRenderer.invoke('session:update-pin', payload),
    matchAnnotations: (payload) => ipcRenderer.invoke('session:match-annotations', payload),
    renderPages: (payload) => ipcRenderer.invoke('session:render-pages', payload),
    clipDataUrl: (payload) => ipcRenderer.invoke('session:clip-data-url', payload),
    exportSession: (payload) => ipcRenderer.invoke('session:export', payload),
    nativeEdit: (action) => ipcRenderer.invoke('hud:native-edit', action),
    checkForUpdates: () => ipcRenderer.invoke('app-update:check'),
    startUpdate: () => ipcRenderer.invoke('app-update:start'),
    devModeStatus: () => ipcRenderer.invoke('dev-mode:status'),
    devModeToggle: () => ipcRenderer.invoke('dev-mode:toggle'),
    onShortcut: (cb) => {
        const handler = (_event, action, meta) => cb(action, meta);
        ipcRenderer.on('hud-shortcut', handler);
        return () => ipcRenderer.removeListener('hud-shortcut', handler);
    },
    onEditAction: (cb) => {
        const handler = (_event, action) => cb(action);
        ipcRenderer.on('hud-edit-action', handler);
        return () => ipcRenderer.removeListener('hud-edit-action', handler);
    },
});
