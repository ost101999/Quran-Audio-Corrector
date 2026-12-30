export {};

declare global {
  interface Window {
    correctorAPI: {
      platform: string;
      initialMode: 'pill' | 'bar' | 'replay';
      windowRole?: 'hud' | 'tracker';
      resize: (bounds: { width: number; height: number; anchorSide?: 'edge' | 'center'; modeName?: 'pill' | 'bar' | 'replay' | 'review' }) => Promise<{ ok: boolean }>;
      snapEdge: () => Promise<{ ok: boolean; side?: 'left' | 'right' }>;
      getHudState: () => Promise<{ micDeviceId?: string; micLabel?: string; callSinkDeviceId?: string; callSinkLabel?: string; mode?: 'pill' | 'bar' }>;
      showContextMenu: () => Promise<void>;
      hideToTray: () => Promise<{ ok: boolean }>;
      saveMic: (payload: { deviceId: string; label: string }) => Promise<any>;
      saveCallSink: (payload: { deviceId: string; label: string }) => Promise<any>;
      restoreAfterReplay: (payload: { hide: boolean }) => Promise<{ ok: boolean }>;
      getStudentAudioStatus: () => Promise<{ mode: string; state: string; pid: number; vmAvailable: boolean }>;
      setReplayRouting: (payload: { active: boolean; isolateLocalMonitoring?: boolean }) => Promise<{ ok: boolean }>;
      onStudentAudioChunk: (cb: (chunk: Uint8Array) => void) => () => void;
      onStudentAudioStatus: (cb: (status: { mode: string; state: string; pid: number; vmAvailable: boolean }) => void) => () => void;
      trackerToggle?: (payload?: { student?: { id: string; name: string; sourcePdfPath: string } }) => Promise<any>;
      getTrackerState?: () => Promise<any>;
      getTrackerSurahs?: () => Promise<Array<{ id: number; name: string; ayahCount: number; startPage: number }>>;
      getTrackerPage?: (page: number) => Promise<any>;
      getTrackerPdfPage?: (payload: {
        page: number;
        sourcePdfPath?: string;
        scale?: number;
        prefetchAdjacent?: boolean;
        hiddenAnnotRects?: Array<{ nx1: number; ny1: number; nx2: number; ny2: number }>;
      }) => Promise<{
        ok: boolean;
        reason?: string;
        imageDataUrl?: string;
        width?: number;
        height?: number;
        stdPage?: number;
        pdfPage?: number;
        totalPdfPages?: number;
        layoutKind?: 'mushaf620' | 'mushaf604';
        mtimeMs?: number;
        size?: number;
        sourcePdfPath?: string;
        requestedPdfPath?: string;
      }>;
      checkTrackerPdfFreshness?: (payload?: { sourcePdfPath?: string }) => Promise<{
        ok: boolean;
        reason?: string;
        readablePath?: string;
        sourcePdfPath?: string;
        mtimeMs?: number;
        size?: number;
      }>;
      getTrackerBookmarks?: (payload?: { sourcePdfPath?: string }) => Promise<{
        ok: boolean;
        reason?: string;
        bookmarks: Array<{
          title: string;
          pdfPage: number | null;
          stdPage: number | null;
          depth: number;
        }>;
        totalPdfPages?: number;
        mtimeMs?: number;
        size?: number;
        sourcePdfPath?: string;
        requestedPdfPath?: string;
      }>;
      updateTrackerBookmark?: (payload: {
        sourcePdfPath?: string;
        outlineIndex: number;
        expectedTitle?: string;
        targetStdPage?: number;
        newTitle?: string;
      }) => Promise<{
        ok: boolean;
        reason?: string;
        error?: string;
        xodoClosed?: boolean;
        xodoCopySynced?: boolean;
        outlineIndex?: number;
        title?: string;
        titleChanged?: boolean;
        stdPage?: number | null;
        pdfPage?: number | null;
        totalPdfPages?: number;
        mtimeMs?: number;
        size?: number;
        sourcePdfPath?: string;
      }>;
      saveTrackerAnnotations?: (payload: {
        sourcePdfPath?: string;
        annotations: Array<{
          stdPage: number;
          tool: 'white-box' | 'yellow-marker' | 'blue-marker';
          nx1: number;
          ny1: number;
          nx2: number;
          ny2: number;
        }>;
      }) => Promise<{
        ok: boolean;
        written?: number;
        reason?: string;
        error?: string;
        xodoClosed?: boolean;
        xodoCopySynced?: boolean;
        mtimeMs?: number;
        size?: number;
        sourcePdfPath?: string;
      }>;
      listTrackerPageAnnotations?: (payload: {
        sourcePdfPath?: string;
        page: number;
      }) => Promise<{
        ok: boolean;
        reason?: string;
        stdPage?: number;
        pdfPage?: number;
        annotations: Array<{
          stdPage: number;
          annotIndex: number;
          subtype: string;
          nm: string;
          nx1: number;
          ny1: number;
          nx2: number;
          ny2: number;
        }>;
      }>;
      saveTrackerAllChanges?: (payload: {
        sourcePdfPath?: string;
        annotations?: Array<{
          stdPage: number;
          tool: 'white-box' | 'yellow-marker' | 'blue-marker';
          nx1: number;
          ny1: number;
          nx2: number;
          ny2: number;
        }>;
        annotationDeletions?: Array<{
          stdPage: number;
          annotIndex: number;
          nm?: string;
          subtype?: string;
          nx1?: number;
          ny1?: number;
          nx2?: number;
          ny2?: number;
        }>;
        bookmarkUpdates?: Array<{
          outlineIndex: number;
          expectedTitle?: string;
          targetStdPage?: number;
          newTitle?: string;
        }>;
        reopenXodo?: boolean;
        reopenPage?: number;
      }) => Promise<{
        ok: boolean;
        bookmarksUpdated?: number;
        annotationsDeleted?: number;
        annotationsWritten?: number;
        updatedBookmarks?: Array<{
          outlineIndex: number;
          title: string;
          stdPage: number | null;
          pdfPage: number | null;
        }>;
        reason?: string;
        error?: string;
        xodoClosed?: boolean;
        xodoCopySynced?: boolean;
        xodoReopened?: boolean;
        mtimeMs?: number;
        size?: number;
        sourcePdfPath?: string;
      }>;
      trackerSetSurah?: (surah: number) => Promise<any>;
      trackerSetPage?: (page: number) => Promise<any>;
      trackerJumpToWord?: (flatIdx: number) => Promise<any>;
      trackerSetAuto?: () => Promise<any>;
      trackerSearchLocal?: (centerPage: number) => Promise<any>;
      trackerPrimeBookmark?: (page: number) => Promise<any>;
      trackerSearchQuran?: (payload: string | { query: string; maxResults?: number }) => Promise<{
        ok: boolean;
        query?: string;
        results: Array<{
          flatIdx: number;
          page: number;
          surah: number;
          surahName: string;
          ayah: number;
          line: number | null;
          snippetTokens: Array<{ text: string; isMatch: boolean }>;
          snippetText: string;
          rank: number;
        }>;
      }>;
      trackerDismissMistake?: (mistakeId: string) => Promise<boolean>;
      trackerOpenReplay?: () => Promise<{ ok: boolean }>;
      trackerOpenInXodo?: (page?: number, opts?: { keepFocus?: boolean }) => Promise<{ ok: boolean; page?: number; error?: string }>;
      trackerSetClickThrough?: (enabled: boolean) => Promise<{ ok: boolean; clickThrough?: boolean }>;
      trackerTempMouseCapture?: (allowInteraction: boolean) => void;
      onTrackerClickThroughChanged?: (cb: (enabled: boolean) => void) => () => void;
      onTrackerSummoned?: (cb: () => void) => () => void;
      onTrackerNavPage?: (cb: (delta: number) => void) => () => void;
      trackerSetSize?: (bounds: { width: number; anchorRight?: boolean }) => Promise<{ ok: boolean; width?: number; height?: number }>;
      trackerResizeStart?: (payload: { corner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' }) => Promise<{ ok: boolean }>;
      trackerResizeMove?: () => void;
      trackerResizeEnd?: () => Promise<{ ok: boolean }>;
      sendTrackerFallbackAudio?: (pcmBytes: Uint8Array) => void;
      onTrackerState?: (cb: (state: any) => void) => () => void;
      onTrackerMistakeAlert?: (cb: (mistake: any) => void) => () => void;
      onTrackerSaveResult?: (cb: (res: { ok: boolean; written: number; error?: string }) => void) => () => void;
      listStudents: () => Promise<Array<{ id: string; name: string; academy: string; sourcePdfPath: string }>>;
      detectActiveStudent: () => Promise<{
        detected: { studentId: string; studentName: string; sourcePdfPath: string; detectedTitle: string } | null;
        foreground?: boolean;
        rawTitle?: string;
      }>;
      openOutputFolder: () => Promise<{ ok: boolean }>;
      loadOrCreateSession: (payload: { studentId?: string; studentName?: string; sourcePdfPath?: string; dateStr?: string }) => Promise<any>;
      addClip: (payload: { sessionKey: string; audioBytes: Uint8Array | number[]; ext?: string; startedAt: number; endedAt: number; durationMs: number }) => Promise<any>;
      removeClip: (payload: { sessionKey: string; clipId?: string | null }) => Promise<any>;
      redoClip: (payload: { sessionKey: string }) => Promise<any>;
      updatePin: (payload: { sessionKey: string; clipId: string; pdfPage: number; xPercent: number; yPercent: number }) => Promise<any>;
      matchAnnotations: (payload: { sessionKey: string; sourcePdfPath?: string; autoSave?: boolean }) => Promise<any>;
      renderPages: (payload: { sourcePdfPath: string; pageNumbers: number[]; scale?: number; recolorAnnotations?: any[] }) => Promise<{ success: boolean; error?: string; images: Record<string, { imageDataUrl: string; width: number; height: number }> }>;
      clipDataUrl: (payload: { sessionKey: string; fileName: string }) => Promise<string>;
      exportSession: (payload: { sessionKey: string; sourcePdfPath?: string; mode: 'web_link' | 'html'; language?: 'ar' | 'en'; autoSave?: boolean }) => Promise<any>;
      nativeEdit: (action: 'undo' | 'redo') => Promise<{ ok: boolean }>;
      checkForUpdates: () => Promise<{ status: 'available' | 'up-to-date' | 'error'; current?: string; latest?: string; error?: string }>;
      startUpdate: () => Promise<{ started: boolean }>;
      devModeStatus?: () => Promise<{ available: boolean; active: boolean; fullSource?: boolean; mainOutdated?: boolean }>;
      devModeToggle?: () => Promise<{ ok: boolean; canceled?: boolean; error?: string; relaunching?: boolean }>;
      onShortcut: (cb: (action: 'toggle-record' | 'undo-last' | 'redo-last' | 'finish-export' | 'toggle-replay', meta?: { hiddenBeforeReplay?: boolean }) => void) => () => void;
      onEditAction: (cb: (action: 'undo' | 'redo') => void) => () => void;
    };
  }
}
