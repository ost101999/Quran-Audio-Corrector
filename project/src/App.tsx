import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  AudioLines,
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  Code2,
  Eye,
  FileCode2,
  FolderOpen,
  GripVertical,
  Link2,
  Loader2,
  Mic,
  Minimize2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Square,
  Trash2,
  UserCheck,
  Volume2,
  X,
} from 'lucide-react';
import { AudioInputDevice, listAudioInputs, Mp3VoiceRecorder, playSoftTone } from './audioEncoder';
import {
  AudioOutputDevice,
  DualCallAudioPlayer,
  LoopbackFallbackCapture,
  ReplayPlaybackState,
  ReplaySnapshot,
  StudentReplayBuffer,
  listAudioOutputs,
} from './studentReplayEngine';

type HudMode = 'pill' | 'bar' | 'replay' | 'review';

interface StudentOption {
  id: string;
  name: string;
  academy: string;
  sourcePdfPath: string;
}

interface SessionClip {
  id: string;
  fileName: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  manualPage: number | null;
  manualXPercent: number | null;
  manualYPercent: number | null;
}

export default function App() {
  const [mode, setMode] = useState<HudMode>(() => {
    const init = window.correctorAPI?.initialMode;
    return init === 'pill' ? 'pill' : (init === 'replay' ? 'replay' : 'bar');
  });
  const [students, setStudents] = useState<StudentOption[]>([]);
  const [manualLock, setManualLock] = useState(false);
  const [selectedStudent, setSelectedStudent] = useState<{
    id: string;
    name: string;
    sourcePdfPath: string;
  }>({ id: '', name: 'في انتظار فتح مصحف...', sourcePdfPath: '' });
  const [session, setSession] = useState<{
    sessionKey: string;
    clips: SessionClip[];
    undoneClips?: SessionClip[];
    startedAt: number;
  } | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [statusMsg, setStatusMsg] = useState('');
  const [recordingAlert, setRecordingAlert] = useState('');
  const [recordingTransition, setRecordingTransition] = useState(false);
  const [busy, setBusy] = useState(false);
  const [audioInputs, setAudioInputs] = useState<AudioInputDevice[]>([]);
  const [activeMic, setActiveMic] = useState<AudioInputDevice | null>(null);
  const [showMicMenu, setShowMicMenu] = useState(false);
  const [showUpdateMenu, setShowUpdateMenu] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{ status: 'available' | 'up-to-date' | 'error'; current?: string; latest?: string } | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [startingUpdate, setStartingUpdate] = useState(false);
  const [devStatus, setDevStatus] = useState<{ available: boolean; active: boolean; fullSource?: boolean; mainOutdated?: boolean } | null>(null);
  const [togglingDev, setTogglingDev] = useState(false);

  // Review state
  const [matchData, setMatchData] = useState<{
    markers: any[];
    unmatchedClips: SessionClip[];
    unmatchedNewAnnotations?: any[];
    allPdfPages: number[];
    sourcePdfPath: string;
    error?: string;
  } | null>(null);
  const [pageImages, setPageImages] = useState<Record<string, { imageDataUrl: string }>>({});
  const [reviewError, setReviewError] = useState('');
  const [activePinClipId, setActivePinClipId] = useState<string | null>(null);
  const [customPageInput, setCustomPageInput] = useState<string>('');
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);

  // Instant student replay state
  const [replaySnapshot, setReplaySnapshot] = useState<ReplaySnapshot | null>(null);
  const [replayState, setReplayState] = useState<ReplayPlaybackState>({
    playing: false,
    currentTime: 0,
    duration: 0,
    hasCallSink: false,
    callSinkLabel: '',
  });
  const [studentAudioStatus, setStudentAudioStatus] = useState<{ mode: string; state: string; pid: number; vmAvailable: boolean }>({
    mode: 'starting',
    state: 'idle',
    pid: 0,
    vmAvailable: false,
  });
  const [audioOutputs, setAudioOutputs] = useState<AudioOutputDevice[]>([]);
  const [activeCallSink, setActiveCallSink] = useState<AudioOutputDevice | null>(null);
  const [showSinkMenu, setShowSinkMenu] = useState(false);

  // Recitation tracker state
  const [trackerActive, setTrackerActive] = useState(false);
  const [trackerMistakeCount, setTrackerMistakeCount] = useState(0);
  const [trackerAlertPulse, setTrackerAlertPulse] = useState(false);

  const recorderRef = useRef<Mp3VoiceRecorder | null>(null);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const replayBufferRef = useRef<StudentReplayBuffer | null>(null);
  const replayPlayerRef = useRef<DualCallAudioPlayer | null>(null);
  const loopbackCaptureRef = useRef<LoopbackFallbackCapture | null>(null);
  const suppressCaptureUntilRef = useRef<number>(0);
  const replayPlayingRef = useRef<boolean>(false);
  const trackerActiveRef = useRef<boolean>(false);
  trackerActiveRef.current = trackerActive;
  const preReplayModeRef = useRef<'pill' | 'bar'>('pill');
  const hiddenAfterReplayRef = useRef<boolean>(false);
  const scrubbingWaveformRef = useRef<boolean>(false);
  const waveformTrackRef = useRef<HTMLDivElement | null>(null);
  const modeRef = useRef<HudMode>(mode);
  modeRef.current = mode;
  const hasRecordingAlert = Boolean(recordingAlert);
  const togglingRecordRef = useRef(false);
  const preparingRecordingRef = useRef(false);
  const captureStartRef = useRef<Promise<void> | null>(null);
  const pendingStopRef = useRef<ReturnType<Mp3VoiceRecorder['stop']> | null>(null);
  const recordingTargetRef = useRef<{ sessionKey: string; sourcePdfPath: string } | null>(null);

  const warnRecording = useCallback((message: string) => {
    setRecordingAlert(message);
    setMode(current => current === 'pill' ? 'bar' : current);
    playSoftTone(300, 260, 0.09);
  }, []);

  const flashStatus = useCallback((msg: string, ms = 3200) => {
    setStatusMsg(msg);
    window.setTimeout(() => {
      setStatusMsg(prev => (prev === msg ? '' : prev));
    }, ms);
  }, []);

  // Resize native Electron window cleanly when switching HUD modes
  useEffect(() => {
    const api = window.correctorAPI;
    if (!api) return;
    if (mode === 'pill') {
      void api.resize({ width: 136, height: 156, anchorSide: 'edge', modeName: 'pill' });
    } else if (mode === 'bar') {
      void api.resize({ width: 432, height: hasRecordingAlert ? 248 : 192, anchorSide: 'edge', modeName: 'bar' });
    } else if (mode === 'replay') {
      void api.resize({ width: 432, height: showSinkMenu ? 196 : 112, anchorSide: 'edge', modeName: 'replay' });
    } else {
      void api.resize({ width: 900, height: 760, anchorSide: 'center', modeName: 'review' });
    }
  }, [mode, hasRecordingAlert, showSinkMenu]);

  // Continuous 30s student audio capture + dual-output replay pipeline
  useEffect(() => {
    const api = window.correctorAPI;
    if (!api) return;
    let alive = true;

    const ring = new StudentReplayBuffer(24000, 30);
    replayBufferRef.current = ring;
    const loopback = new LoopbackFallbackCapture();
    loopbackCaptureRef.current = loopback;

    const player = new DualCallAudioPlayer({
      onProgress: (st) => {
        if (!alive) return;
        const wasPlaying = replayPlayingRef.current;
        replayPlayingRef.current = st.playing;
        if (wasPlaying && !st.playing) {
          suppressCaptureUntilRef.current = Date.now() + 260;
        }
        setReplayState(st);
      },
      onRoutingChange: (active, isolateLocalMonitoring) => {
        void api.setReplayRouting({ active, isolateLocalMonitoring });
      },
    });
    replayPlayerRef.current = player;

    const syncCallOutputs = async () => {
      try {
        const saved = await api.getHudState().catch(() => null);
        const outputs = await listAudioOutputs();
        if (!alive) return;
        setAudioOutputs(outputs);
        const pref = saved?.callSinkDeviceId || saved?.callSinkLabel
          ? { deviceId: saved.callSinkDeviceId, label: saved.callSinkLabel }
          : null;
        const resolved = await player.resolveCallSink(pref);
        if (alive) setActiveCallSink(resolved);
      } catch { /* ignore */ }
    };

    void syncCallOutputs();
    navigator.mediaDevices?.addEventListener?.('devicechange', syncCallOutputs);

    const ensureCaptureMode = async (st: { mode: string; state: string; pid: number; vmAvailable: boolean }) => {
      if (!alive) return;
      setStudentAudioStatus(st);
      if (st.mode === 'zoom-native') {
        if (loopback.isActive()) loopback.stop();
      } else if (st.mode === 'fallback-loopback') {
        if (!loopback.isActive()) {
          await loopback.start((samples) => {
            if (!alive || replayPlayingRef.current || Date.now() < suppressCaptureUntilRef.current) return;
            ring.pushFloat32Samples(samples);
            if (trackerActiveRef.current && api.sendTrackerFallbackAudio) {
              const pcmBytes = new Uint8Array(samples.length * 2);
              for (let i = 0; i < samples.length; i++) {
                const s = Math.max(-1, Math.min(1, samples[i]));
                const v = Math.round(s * 32767);
                pcmBytes[i * 2] = v & 0xff;
                pcmBytes[i * 2 + 1] = (v >> 8) & 0xff;
              }
              api.sendTrackerFallbackAudio(pcmBytes);
            }
          });
        }
      }
    };

    void api.getStudentAudioStatus().then(ensureCaptureMode).catch(() => {});
    const unsubStatus = api.onStudentAudioStatus((st) => {
      void ensureCaptureMode(st);
    });
    const unsubChunk = api.onStudentAudioChunk((chunk) => {
      if (!alive || replayPlayingRef.current || Date.now() < suppressCaptureUntilRef.current) return;
      ring.pushPcm16Bytes(chunk);
    });

    if (api.initialMode === 'replay') {
      void api.getHudState().then((saved) => {
        if (!alive) return;
        preReplayModeRef.current = saved?.mode === 'pill' ? 'pill' : 'bar';
        const snap = ring.captureSnapshot(90);
        setReplaySnapshot(snap);
        const defaultStart = Math.max(0, snap.durationSeconds - 15);
        player.loadSnapshot(snap, defaultStart);
        if (defaultStart > 0) {
          player.seek(defaultStart);
        }
      }).catch(() => {});
    }

    return () => {
      alive = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', syncCallOutputs);
      unsubStatus();
      unsubChunk();
      player.dispose();
      loopback.stop();
      void api.setReplayRouting({ active: false });
    };
  }, []);

  // Subscribe to live recitation tracker state & private error chime
  useEffect(() => {
    const api = window.correctorAPI;
    if (!api) return;
    let alive = true;

    void api.getTrackerState?.().then((st) => {
      if (!alive || !st) return;
      setTrackerActive(Boolean(st.active));
      setTrackerMistakeCount(st.position?.mistakes?.length || 0);
    }).catch(() => {});

    const unsubTrackerState = api.onTrackerState?.((st) => {
      if (!alive || !st) return;
      setTrackerActive(Boolean(st.active));
      setTrackerMistakeCount(st.position?.mistakes?.length || 0);
    });

    const unsubTrackerAlert = api.onTrackerMistakeAlert?.(() => {
      if (!alive) return;
      setTrackerAlertPulse(true);
      playSoftTone(660, 110, 0.08);
      window.setTimeout(() => {
        if (alive) playSoftTone(880, 140, 0.08);
      }, 115);
      window.setTimeout(() => {
        if (alive) setTrackerAlertPulse(false);
      }, 1600);
    });

    const unsubTrackerSave = api.onTrackerSaveResult?.((res) => {
      if (!alive || !res) return;
      if (res.ok && res.written > 0) {
        flashStatus(`تم حفظ ${res.written} تظليل خطأ في مصحف الطالب`, 4200);
      } else if (!res.ok && res.error) {
        flashStatus(res.error, 4000);
      }
    });

    return () => {
      alive = false;
      if (unsubTrackerState) unsubTrackerState();
      if (unsubTrackerAlert) unsubTrackerAlert();
      if (unsubTrackerSave) unsubTrackerSave();
    };
  }, [flashStatus]);

  // Warm up microphone pipeline once on boot (auto-defaults to Voicemeeter Out B1 or saved choice)
  useEffect(() => {
    let alive = true;
    const rec = new Mp3VoiceRecorder();
    recorderRef.current = rec;

    const refreshDevices = async () => {
      try {
        const list = await listAudioInputs();
        if (alive) setAudioInputs(list);
      } catch { /* ignore */ }
    };

    const initMic = async () => {
      try {
        const saved = await window.correctorAPI?.getHudState().catch(() => null);
        const pref = saved?.micDeviceId || saved?.micLabel
          ? { deviceId: saved.micDeviceId, label: saved.micLabel }
          : null;
        await rec.warmUp(pref);
        if (!alive) return;
        setActiveMic(rec.getActiveMic());
        await refreshDevices();
      } catch { /* ignore */ }
    };

    void initMic();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
    return () => {
      alive = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
      rec.dispose();
    };
  }, []);

  const openReplayBar = useCallback((hiddenBefore = false) => {
    if (modeRef.current !== 'replay') {
      preReplayModeRef.current = modeRef.current === 'pill' ? 'pill' : 'bar';
      hiddenAfterReplayRef.current = hiddenBefore;
    }
    setShowMicMenu(false);
    setShowUpdateMenu(false);
    setShowSinkMenu(false);

    const ring = replayBufferRef.current;
    const player = replayPlayerRef.current;
    if (ring && player) {
      const snap = ring.captureSnapshot(90);
      setReplaySnapshot(snap);
      const defaultStart = Math.max(0, snap.durationSeconds - 15);
      player.loadSnapshot(snap, defaultStart);
      if (defaultStart > 0) {
        player.seek(defaultStart);
      }
      setReplayState(prev => ({
        ...prev,
        playing: false,
        currentTime: defaultStart,
        duration: snap.durationSeconds,
      }));
    }
    setMode('replay');
  }, []);

  const closeReplayBar = useCallback(() => {
    setShowSinkMenu(false);
    replayPlayerRef.current?.stop();
    replayPlayingRef.current = false;
    const restoreMode = preReplayModeRef.current;
    const shouldHide = hiddenAfterReplayRef.current;
    hiddenAfterReplayRef.current = false;
    setMode(restoreMode);
    if (shouldHide) {
      void window.correctorAPI?.restoreAfterReplay({ hide: true });
    }
  }, []);

  const toggleReplayPlayback = useCallback(async () => {
    const player = replayPlayerRef.current;
    if (!player) return;
    const st = player.getState();
    if (st.duration <= 0) return;
    if (st.playing) {
      player.pause();
    } else {
      await player.play();
    }
  }, []);

  const handleReplayShortcut = useCallback((meta?: { hiddenBeforeReplay?: boolean }) => {
    if (modeRef.current !== 'replay') {
      openReplayBar(Boolean(meta?.hiddenBeforeReplay));
    } else {
      closeReplayBar();
    }
  }, [openReplayBar, closeReplayBar]);

  // Toggle between compact Pill and expanded Bar with Esc, plus Space / Arrows in Replay mode
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (modeRef.current === 'replay') {
        if (e.key === 'Escape' && !e.repeat) {
          e.preventDefault();
          if (showSinkMenu) {
            setShowSinkMenu(false);
          } else {
            closeReplayBar();
          }
          return;
        }
        if ((e.code === 'Space' || e.key === ' ') && !e.repeat) {
          e.preventDefault();
          void toggleReplayPlayback();
          return;
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const st = replayPlayerRef.current?.getState();
          if (st) replayPlayerRef.current?.seek(st.currentTime - 5);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const st = replayPlayerRef.current?.getState();
          if (st) replayPlayerRef.current?.seek(st.currentTime + 5);
          return;
        }
      }

      if (e.key !== 'Escape' || e.repeat) return;
      e.preventDefault();
      if (showMicMenu) {
        setShowMicMenu(false);
        return;
      }
      if (showUpdateMenu) {
        setShowUpdateMenu(false);
        return;
      }
      setMode(prev => (prev === 'pill' ? 'bar' : 'pill'));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showMicMenu, showUpdateMenu, showSinkMenu, closeReplayBar, toggleReplayPlayback]);

  const checkAppUpdates = useCallback(async (silent = false) => {
    if (!window.correctorAPI?.checkForUpdates) return;
    if (!silent) setCheckingUpdate(true);
    try {
      const res = await window.correctorAPI.checkForUpdates();
      setUpdateInfo(prev => (silent && res.status === 'error' && prev?.status ? prev : res));
    } catch {
      if (!silent) {
        setUpdateInfo(prev => ({ status: 'error', current: prev?.current }));
      }
    } finally {
      if (!silent) setCheckingUpdate(false);
    }
  }, []);

  // Load students list, check updates on boot, and re-check silently every 30 minutes
  useEffect(() => {
    window.correctorAPI?.listStudents().then(setStudents).catch(() => {});
    const refreshDevStatus = () => {
      void window.correctorAPI?.devModeStatus?.().then(setDevStatus).catch(() => {});
    };
    refreshDevStatus();
    window.addEventListener('focus', refreshDevStatus);
    void checkAppUpdates(false);
    const timer = window.setInterval(() => {
      void checkAppUpdates(true);
    }, 30 * 60 * 1000);
    return () => {
      window.removeEventListener('focus', refreshDevStatus);
      window.clearInterval(timer);
    };
  }, [checkAppUpdates]);

  // Ensure a session exists whenever selectedStudent changes
  const syncSessionForStudent = useCallback(async (info: { id: string; name: string; sourcePdfPath: string }) => {
    if (!window.correctorAPI) return;
    setMatchData(null);
    setPageImages({});
    setActivePinClipId(null);
    setReviewError('');
    try {
      const loaded = await window.correctorAPI.loadOrCreateSession({
        studentId: info.id,
        studentName: info.name,
        sourcePdfPath: info.sourcePdfPath,
      });
      setSession(loaded);
    } catch {
      setSession(null);
    }
  }, []);

  const applyDetectedStudent = useCallback((detected: any) => {
    if (!detected?.studentName) return;
    const next = {
      id: detected.studentId || '',
      name: detected.studentName,
      sourcePdfPath: detected.sourcePdfPath || '',
    };
    setSelectedStudent(prev => {
      if (prev.name === next.name && prev.sourcePdfPath === next.sourcePdfPath) return prev;
      void syncSessionForStudent(next);
      return next;
    });
  }, [syncSessionForStudent]);

  const pollActiveStudent = useCallback(async (detectedOverride?: any) => {
    if (manualLock || isRecording || togglingRecordRef.current || modeRef.current === 'review' || !window.correctorAPI) return;
    if (detectedOverride?.studentName) {
      applyDetectedStudent(detectedOverride);
      return;
    }
    try {
      const res = await window.correctorAPI.detectActiveStudent();
      if (togglingRecordRef.current) return;
      if (res?.detected?.studentName) {
        applyDetectedStudent(res.detected);
      }
    } catch { /* ignore */ }
  }, [manualLock, isRecording, applyDetectedStudent]);

  // Poll active Xodo / Acrobat window when not manually locked
  useEffect(() => {
    void pollActiveStudent();
    const timer = window.setInterval(() => { void pollActiveStudent(); }, 3800);
    return () => window.clearInterval(timer);
  }, [pollActiveStudent]);

  // Elapsed recording seconds ticker
  useEffect(() => {
    if (!isRecording) {
      setRecordSeconds(0);
      return;
    }
    const id = window.setInterval(() => setRecordSeconds(s => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [isRecording]);

  const toggleRecording = useCallback(async (micInterrupted = false) => {
    const api = window.correctorAPI;
    if (togglingRecordRef.current) {
      if (preparingRecordingRef.current && !pendingStopRef.current && recorderRef.current) {
        const recorder = recorderRef.current;
        pendingStopRef.current = (captureStartRef.current || Promise.resolve()).then(() => recorder.stop());
        void pendingStopRef.current.catch(() => {});
        setIsRecording(false);
      }
      return;
    }
    if (busy || !api) return;
    togglingRecordRef.current = true;
    setRecordingTransition(true);
    try {
      if (!isRecording) {
        setRecordingAlert('');
        if (!selectedStudent.sourcePdfPath) {
          warnRecording('التسجيل لم يبدأ. افتح مصحف الطالب أو اختر طالبًا مرتبطًا بمصحف.');
          return;
        }
        if (!recorderRef.current) recorderRef.current = new Mp3VoiceRecorder();
        const recorder = recorderRef.current;
        preparingRecordingRef.current = true;
        pendingStopRef.current = null;
        const capture = recorder.start();
        captureStartRef.current = capture;
        void capture.catch(() => {});
        void capture.then(() => {
          if (preparingRecordingRef.current && !pendingStopRef.current) {
            setIsRecording(true);
            playSoftTone(1050, 80, 0.06);
            flashStatus('جاري التسجيل والتحقق من المصحف...');
          }
        }).catch(() => {});
        flashStatus('جاري التحقق من المصحف...');
        let targetSession;
        try {
          targetSession = await api.loadOrCreateSession({
            studentId: selectedStudent.id,
            studentName: selectedStudent.name,
            sourcePdfPath: selectedStudent.sourcePdfPath,
          });
          if (!targetSession?.sessionKey) throw new Error('Session unavailable');
          setSession(targetSession);
        } catch {
          await capture.catch(() => {});
          recorder.discard();
          setIsRecording(false);
          preparingRecordingRef.current = false;
          captureStartRef.current = null;
          pendingStopRef.current = null;
          warnRecording('التسجيل لم يبدأ. تعذّر تجهيز جلسة الطالب لحفظ التسجيل.');
          return;
        }
        const target = { sessionKey: targetSession.sessionKey, sourcePdfPath: selectedStudent.sourcePdfPath };
        try {
          const checked = await api.matchAnnotations({ ...target, autoSave: false });
          if (!checked?.success) {
            throw new Error(checked?.error || 'تعذّرت قراءة مصحف الطالب.');
          }
        } catch (error) {
          await capture.catch(() => {});
          recorder.discard();
          setIsRecording(false);
          preparingRecordingRef.current = false;
          captureStartRef.current = null;
          pendingStopRef.current = null;
          warnRecording(`التسجيل لم يبدأ. ${error instanceof Error ? error.message : 'تعذّرت قراءة مصحف الطالب.'}`);
          return;
        }
        try {
          await capture;
          preparingRecordingRef.current = false;
          captureStartRef.current = null;
          const pendingStop = pendingStopRef.current as ReturnType<Mp3VoiceRecorder['stop']> | null;
          pendingStopRef.current = null;
          if (pendingStop) {
            try {
              const result = await pendingStop;
              if (result.silent || result.bytes.length === 0) {
                warnRecording('التسجيل صامت ولم يُحفظ. تأكد من اختيار الميكروفون الصحيح.');
                return;
              }
              const saved = await api.addClip({ sessionKey: target.sessionKey, audioBytes: result.bytes, ext: 'mp3', startedAt: result.startedAt, endedAt: result.endedAt, durationMs: result.durationMs });
              if (!saved?.session || !saved?.clip?.id) throw new Error('Clip was not saved');
              setSession(saved.session);
              flashStatus(`تم حفظ التسجيل (${saved.session.clips.length})`);
              return saved.session;
            } catch {
              warnRecording('تعذّر حفظ المقطع الصوتي. حاول تسجيله مرة أخرى.');
              return;
            }
          }
          recordingTargetRef.current = target;
          setIsRecording(true);
          flashStatus('جاري التسجيل... (F20 للإيقاف)');
        } catch {
          preparingRecordingRef.current = false;
          captureStartRef.current = null;
          pendingStopRef.current = null;
          recorder.discard();
          setIsRecording(false);
          warnRecording('التسجيل لم يبدأ. تعذّر تشغيل الميكروفون.');
        }
        return;
      }

      const rec = recorderRef.current;
      const target = recordingTargetRef.current;
      recordingTargetRef.current = null;
      setIsRecording(false);
      if (!rec || !target) {
        warnRecording('تعذّر حفظ التسجيل. جلسة التسجيل غير متاحة.');
        return;
      }
      flashStatus('جاري حفظ التصحيح...', 2500);
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));

      let saved;
      try {
        const result = await rec.stop();
        if (result.silent || result.bytes.length === 0) {
          warnRecording(micInterrupted
            ? 'انقطع الميكروفون أثناء التسجيل ولم يُحفظ مقطع صوتي.'
            : 'التسجيل صامت ولم يُحفظ. تأكد من اختيار الميكروفون الصحيح.');
          return;
        }
        saved = await api.addClip({
          sessionKey: target.sessionKey,
          audioBytes: result.bytes,
          ext: 'mp3',
          startedAt: result.startedAt,
          endedAt: result.endedAt,
          durationMs: result.durationMs,
        });
        if (!saved?.session || !saved?.clip?.id) throw new Error('Clip was not saved');
        setSession(saved.session);
      } catch {
        warnRecording('تعذّر حفظ المقطع الصوتي. حاول تسجيله مرة أخرى.');
        return;
      }

      if (micInterrupted) {
        warnRecording('انقطع الميكروفون أثناء التسجيل. تم حفظ الجزء اللي اتسجّل قبل الانقطاع.');
        return saved.session;
      }
      playSoftTone(700, 100, 0.06);
      setRecordingAlert('');
      flashStatus(`تم حفظ التسجيل (${saved.session.clips.length})`);
      return saved.session;
    } finally {
      togglingRecordRef.current = false;
      setRecordingTransition(false);
    }
  }, [busy, isRecording, selectedStudent, flashStatus, warnRecording]);

  useEffect(() => {
    if (!isRecording) return;
    let warnedAboutSilence = false;
    const timer = window.setInterval(() => {
      const recorder = recorderRef.current;
      if (recorder?.hasCaptureInterrupted()) {
        void toggleRecording(true);
      } else if (!warnedAboutSilence && recorder?.isMissingAudioSignal()) {
        warnedAboutSilence = true;
        warnRecording('الميكروفون مش لاقط صوت. تأكد من الميكروفون المختار ومستوى الصوت.');
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [isRecording, toggleRecording, warnRecording]);

  const handleUndoLast = useCallback(async () => {
    if (!session || isRecording || togglingRecordRef.current || !window.correctorAPI) return;
    const res = await window.correctorAPI.removeClip({ sessionKey: session.sessionKey });
    if (res?.removed) {
      setSession(res.session);
      playSoftTone(420, 140, 0.06);
      flashStatus('تم التراجع عن آخر تسجيل (F21 للإرجاع)');
    } else {
      flashStatus('لا توجد تسجيلات للتراجع');
    }
  }, [session, isRecording, flashStatus]);

  const handleRedoLast = useCallback(async () => {
    if (!session || isRecording || togglingRecordRef.current || !window.correctorAPI) return;
    const res = await window.correctorAPI.redoClip({ sessionKey: session.sessionKey });
    if (res?.restored) {
      setSession(res.session);
      playSoftTone(580, 120, 0.06);
      flashStatus(`تمت إعادة التسجيل (${res.session.clips?.length || 0})`);
    } else {
      flashStatus('لا توجد تسجيلات متراجع عنها للإرجاع');
    }
  }, [session, isRecording, flashStatus]);

  const openReviewModal = useCallback(async (sessionKey = session?.sessionKey) => {
    if (!sessionKey || recordingTargetRef.current || togglingRecordRef.current || !window.correctorAPI) return;
    setBusy(true);
    setMode('review');
    setPageImages({});
    setReviewError('');
    try {
      const matched = await window.correctorAPI.matchAnnotations({
        sessionKey,
        sourcePdfPath: selectedStudent.sourcePdfPath,
        autoSave: true,
      });
      setMatchData(matched);
      if (!matched?.success) {
        const msg = matched?.error || 'لم يتم العثور على ملف PDF مصحف الطالب.';
        setReviewError(msg);
        warnRecording(msg);
        return;
      }
      if (matched.unmatchedClips?.length > 0) {
        setActivePinClipId(matched.unmatchedClips[0].id);
      } else {
        setActivePinClipId(null);
      }
      const pagesToRender = new Set<number>(matched.allPdfPages?.length ? matched.allPdfPages : (matched.suggestedPages || [1]));
      if (matched.sourcePdfPath && pagesToRender.size > 0) {
        const rendered = await window.correctorAPI.renderPages({
          sourcePdfPath: matched.sourcePdfPath,
          pageNumbers: [...pagesToRender].sort((a, b) => a - b),
          scale: 1.5,
          recolorAnnotations: matched.unmatchedNewAnnotations || [],
        });
        if (rendered?.success && rendered?.images && Object.keys(rendered.images).length > 0) {
          setPageImages(rendered.images);
        } else {
          const msg = rendered?.error || 'تعذّر عرض صفحات المصحف داخل المعاينة.';
          setReviewError(msg);
          warnRecording(msg);
        }
      }
    } catch {
      const msg = 'تعذر تحميل صفحات المعاينة.';
      setReviewError(msg);
      warnRecording(msg);
    } finally {
      setBusy(false);
    }
  }, [session, selectedStudent.sourcePdfPath, warnRecording]);

  const handleExport = useCallback(async (exportMode: 'web_link' | 'html') => {
    if (busy || !session || togglingRecordRef.current || !window.correctorAPI) return;
    const targetSession = isRecording ? await toggleRecording() : session;
    if (!targetSession) return;
    setBusy(true);
    flashStatus(exportMode === 'web_link' ? 'جاري التجهيز والرفع كرابط...' : 'جاري إنشاء ملف HTML التفاعلي...');
    try {
      const res = await window.correctorAPI.exportSession({
        sessionKey: targetSession.sessionKey,
        sourcePdfPath: selectedStudent.sourcePdfPath,
        mode: exportMode,
        language: /[\u0600-\u06FF]/.test(selectedStudent.name) ? 'ar' : 'en',
        autoSave: true,
      });
      if (res?.success) {
        playSoftTone(1200, 120, 0.06);
        if ((res.unmatchedCount || 0) > 0) {
          warnRecording(`تم التصدير. لم يُضَف ${res.unmatchedCount} من التسجيلات لعدم ارتباطها بتظليل.`);
        } else {
          setRecordingAlert('');
          flashStatus(exportMode === 'web_link' ? 'تم رفع ونسخ الرابط بنجاح ✅' : 'تم حفظ ونسخ ملف HTML ✅', 5000);
        }
      } else if (res?.needsManualReview) {
        warnRecording('تعذّر التصدير. حدّد مواضع التسجيلات في المعاينة.');
        await openReviewModal(targetSession.sessionKey);
      } else {
        warnRecording(res?.error || 'تعذّر التصدير.');
      }
    } catch {
      warnRecording('تعذّر التصدير. التسجيلات المحفوظة موجودة في الجلسة.');
    } finally {
      setBusy(false);
    }
  }, [busy, session, isRecording, toggleRecording, selectedStudent.name, selectedStudent.sourcePdfPath, flashStatus, warnRecording, openReviewModal]);

  const shortcutHandlersRef = useRef({
    toggleRecording,
    handleUndoLast,
    handleRedoLast,
    handleExport,
    handleReplayShortcut,
    pollActiveStudent,
  });
  shortcutHandlersRef.current = {
    toggleRecording,
    handleUndoLast,
    handleRedoLast,
    handleExport,
    handleReplayShortcut,
    pollActiveStudent,
  };

  // Listen to global shortcuts F17 / F19 / F22 / F21 / F20 and focused Undo/Redo shortcuts
  useEffect(() => {
    const isTypingElement = (el: Element | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName.toUpperCase();
      return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
    };

    const onFocusedUndoRedo = (e: KeyboardEvent) => {
      if (e.repeat || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      if (isTypingElement(document.activeElement)) return;
      const h = shortcutHandlersRef.current;
      if (e.code === 'KeyZ' && !e.shiftKey) {
        e.preventDefault();
        void h.handleUndoLast();
      } else if ((e.code === 'KeyY' && !e.shiftKey) || (e.code === 'KeyZ' && e.shiftKey)) {
        e.preventDefault();
        void h.handleRedoLast();
      }
    };

    window.addEventListener('keydown', onFocusedUndoRedo);
    const unsubGlobal = window.correctorAPI?.onShortcut((action, meta) => {
      const h = shortcutHandlersRef.current;
      if (action === 'toggle-record') void h.toggleRecording();
      else if (action === 'undo-last') void h.handleUndoLast();
      else if (action === 'redo-last') void h.handleRedoLast();
      else if (action === 'finish-export') void h.handleExport('web_link');
      else if (action === 'toggle-replay') h.handleReplayShortcut(meta);
      else if (action === 'refresh-student') void h.pollActiveStudent(meta);
    });
    const unsubEdit = window.correctorAPI?.onEditAction((action) => {
      if (isTypingElement(document.activeElement)) {
        void window.correctorAPI?.nativeEdit(action);
        return;
      }
      const h = shortcutHandlersRef.current;
      if (action === 'undo') void h.handleUndoLast();
      else if (action === 'redo') void h.handleRedoLast();
    });

    return () => {
      window.removeEventListener('keydown', onFocusedUndoRedo);
      if (unsubGlobal) unsubGlobal();
      if (unsubEdit) unsubEdit();
    };
  }, []);

  const playClipAudio = async (clip: { id: string; fileName: string }) => {
    if (!session || !window.correctorAPI) return;
    if (playingClipId === clip.id && audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      setPlayingClipId(null);
      return;
    }
    const url = await window.correctorAPI.clipDataUrl({ sessionKey: session.sessionKey, fileName: clip.fileName });
    if (!url) return;
    if (audioPlayerRef.current) audioPlayerRef.current.pause();
    const audio = new Audio(url);
    audioPlayerRef.current = audio;
    setPlayingClipId(clip.id);
    audio.onended = () => setPlayingClipId(null);
    await audio.play().catch(() => setPlayingClipId(null));
  };

  const handlePageImageClick = async (pdfPage: number, e: React.MouseEvent<HTMLDivElement>) => {
    if (!activePinClipId || !session || !window.correctorAPI) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xPercent = Number((((e.clientX - rect.left) / rect.width) * 100).toFixed(2));
    const yPercent = Number((((e.clientY - rect.top) / rect.height) * 100).toFixed(2));
    const updated = await window.correctorAPI.updatePin({
      sessionKey: session.sessionKey,
      clipId: activePinClipId,
      pdfPage,
      xPercent,
      yPercent,
    });
    setSession(updated);
    setActivePinClipId(null);
    await openReviewModal();
  };

  const handleLoadExtraPage = async () => {
    const p = Number(customPageInput);
    if (!Number.isInteger(p) || p < 1 || !matchData?.sourcePdfPath || !window.correctorAPI) return;
    setBusy(true);
    try {
      const rendered = await window.correctorAPI.renderPages({
        sourcePdfPath: matchData.sourcePdfPath,
        pageNumbers: [p],
        scale: 1.5,
        recolorAnnotations: matchData.unmatchedNewAnnotations || [],
      });
      if (rendered?.images) {
        setPageImages(prev => ({ ...prev, ...rendered.images }));
      }
    } finally {
      setBusy(false);
    }
  };

  const clipsCount = session?.clips?.length || 0;
  const redoCount = session?.undoneClips?.length || 0;
  const alertBanner = recordingAlert && (
    <div role="alert" className="flex shrink-0 items-start gap-2 rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-2 text-xs font-semibold text-amber-100">
      <Bell aria-hidden="true" size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{recordingAlert}</span>
      <button type="button" aria-label="إغلاق التنبيه" onClick={() => setRecordingAlert('')} className="hud-no-drag shrink-0 rounded p-0.5 hover:bg-white/15">
        <X size={14} />
      </button>
    </div>
  );

  // === MODE 1: COLLAPSED EDGE PILL ===
  if (mode === 'pill') {
    const shortStudentName = selectedStudent.name === 'في انتظار فتح مصحف...'
      ? 'بانتظار مصحف'
      : selectedStudent.name;
    const pillShadow = busy
      ? '0 10px 22px -6px rgba(14, 165, 233, 0.34), 0 0 18px -4px rgba(56, 189, 248, 0.24)'
      : isRecording
        ? '0 10px 22px -6px rgba(244, 63, 94, 0.38), 0 0 18px -4px rgba(251, 113, 133, 0.26)'
        : '0 10px 20px -6px rgba(2, 6, 23, 0.55), 0 4px 12px -4px rgba(16, 185, 129, 0.16)';
    const btnShadow = busy
      ? '0 6px 14px -3px rgba(56, 189, 248, 0.42)'
      : isRecording
        ? '0 6px 14px -3px rgba(244, 63, 94, 0.45)'
        : '0 6px 14px -3px rgba(16, 185, 129, 0.42)';

    return (
      <div
        className="w-full h-full flex items-center justify-center p-5"
        onContextMenu={(e) => {
          e.preventDefault();
          void window.correctorAPI?.showContextMenu();
        }}
      >
        <div
          style={{
            boxShadow: pillShadow,
            background: busy
              ? 'linear-gradient(160deg, rgba(12, 74, 110, 0.94), rgba(15, 23, 42, 0.97))'
              : isRecording
                ? 'linear-gradient(160deg, rgba(136, 19, 55, 0.94), rgba(30, 10, 20, 0.97))'
                : 'linear-gradient(160deg, rgba(30, 41, 59, 0.93), rgba(15, 23, 42, 0.97))',
          }}
          className={`hud-drag relative w-full h-full rounded-[22px] border flex flex-col items-center justify-between py-2 px-1.5 transition-all duration-300 ${
            busy
              ? 'border-sky-400/60'
              : isRecording
                ? 'border-rose-400/65'
                : 'border-emerald-400/35'
          }`}
        >
          {updateInfo?.status === 'available' && (
            <button
              type="button"
              onClick={() => {
                setShowMicMenu(false);
                setShowUpdateMenu(true);
                setMode('bar');
              }}
              title={`تحديث جديد متاح (v${updateInfo.latest}) — اضغط للفتح`}
              className="hud-no-drag absolute -top-1.5 -left-1.5 w-5 h-5 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 border border-slate-900 shadow-md flex items-center justify-center z-20 transition-transform hover:scale-110 active:scale-95"
            >
              <Bell size={10} strokeWidth={2.6} />
            </button>
          )}
          {/* Compact Student Name */}
          <div
            className="w-full px-1 flex items-center justify-center gap-1"
            title={
              selectedStudent.sourcePdfPath
                ? `${selectedStudent.name} — ${(selectedStudent.sourcePdfPath.split(/[\\/]/).pop() || '').replace(/\.pdf$/i, '')}`
                : selectedStudent.name
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                selectedStudent.sourcePdfPath ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            <span dir="auto" className="text-[10px] font-bold text-slate-200 truncate leading-tight">
              {shortStudentName}
            </span>
          </div>

          {/* Main Circular Action Button (Record / Stop / Upload Animation) */}
          <button
            type="button"
            disabled={busy || (recordingTransition && !preparingRecordingRef.current)}
            onClick={() => void toggleRecording()}
            style={{
              boxShadow: btnShadow,
              background: busy
                ? 'linear-gradient(135deg, #38bdf8, #0284c7)'
                : isRecording
                  ? 'linear-gradient(135deg, #fb7185, #e11d48)'
                  : 'linear-gradient(135deg, #34d399, #059669)',
            }}
            title={
              busy
                ? 'جاري التجهيز والرفع...'
                : isRecording
                  ? 'إيقاف التسجيل (F20)'
                  : 'بدء التسجيل (F20)'
            }
            className={`hud-no-drag relative w-10 h-10 rounded-full flex items-center justify-center text-white transition-all duration-200 active:scale-95 ${
              isRecording ? 'animate-pulse' : 'hover:brightness-110'
            }`}
          >
            {busy ? (
              <>
                <span className="absolute -inset-1 rounded-full border-2 border-sky-300/30 border-t-white animate-spin pointer-events-none" />
                <ArrowUp size={17} strokeWidth={2.6} className="animate-upload-float" />
              </>
            ) : isRecording ? (
              <Square size={15} fill="currentColor" />
            ) : (
              <Mic size={17} />
            )}
          </button>

          {/* Expand / Counter + Instant Replay + Tracker Row */}
          <div className="hud-no-drag w-full flex items-center gap-1">
            <button
              type="button"
              onClick={() => openReplayBar(false)}
              title="إسماع الطالب (G3)"
              className="w-6 h-6 shrink-0 rounded-xl bg-amber-400/15 hover:bg-amber-400/30 border border-amber-400/30 text-amber-300 flex items-center justify-center transition-colors"
            >
              <AudioLines size={12} />
            </button>
            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerToggle?.(manualLock ? { student: selectedStudent } : undefined)}
              title="متتبع التسميع (G2)"
              className={`relative w-6 h-6 shrink-0 rounded-xl border flex items-center justify-center transition-colors ${
                trackerAlertPulse
                  ? 'bg-rose-500/35 border-rose-400 text-rose-100 animate-pulse'
                  : trackerActive
                    ? 'bg-emerald-500/25 border-emerald-400/50 text-emerald-200'
                    : 'bg-white/10 hover:bg-white/20 border-white/15 text-slate-300'
              }`}
            >
              <BookOpen size={11} />
              {trackerActive && trackerMistakeCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[13px] h-[13px] px-0.5 rounded-full bg-rose-500 text-white text-[8px] font-bold flex items-center justify-center">
                  {trackerMistakeCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setMode('bar')}
              title="توسيع شريط المصحح الصوتي"
              className="flex-1 min-w-0 h-6 rounded-xl px-1 bg-white/10 hover:bg-white/20 text-white text-[11px] font-bold flex items-center justify-center gap-1 transition-colors"
            >
              <span>{busy ? 'رفع...' : isRecording ? `${recordSeconds}ث` : recordingTransition ? 'لحظة...' : clipsCount}</span>
              {!busy && <Volume2 size={11} className="text-emerald-300" />}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // === MODE 2B: INSTANT STUDENT REPLAY WAVEFORM BAR ===
  if (mode === 'replay') {
    const bars = replaySnapshot?.bars || new Array(90).fill(0);
    const duration = replayState.duration || replaySnapshot?.durationSeconds || 0;
    const current = Math.min(duration, replayState.currentTime || 0);
    const progress = duration > 0 ? Math.max(0, Math.min(1, current / duration)) : 0;

    const formatTime = (secs: number) => {
      const s = Math.max(0, Math.floor(secs));
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      return `${mm}:${ss}`;
    };

    const seekAtClientX = (clientX: number, autoPlay: boolean) => {
      const track = waveformTrackRef.current;
      const player = replayPlayerRef.current;
      if (!track || !player || duration <= 0) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const targetTime = ratio * duration;
      if (autoPlay) {
        void player.play(targetTime);
      } else {
        player.seek(targetTime);
      }
    };

    const isZoomLive = studentAudioStatus.mode === 'zoom-native' && studentAudioStatus.pid > 0;
    const statusDotClass = isZoomLive
      ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]'
      : studentAudioStatus.mode === 'fallback-loopback'
        ? 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.75)]'
        : 'bg-slate-500';

    return (
      <div
        className="w-full h-full p-3.5"
        onContextMenu={(e) => {
          e.preventDefault();
          void window.correctorAPI?.showContextMenu();
        }}
      >
        <div
          style={{
            boxShadow: replayState.playing
              ? '0 12px 28px -6px rgba(2, 6, 23, 0.7), 0 0 22px -6px rgba(251, 191, 36, 0.28)'
              : '0 12px 26px -6px rgba(2, 6, 23, 0.65), 0 4px 14px -4px rgba(15, 23, 42, 0.45)',
            background: 'linear-gradient(160deg, rgba(17, 24, 39, 0.96), rgba(9, 13, 24, 0.98))',
          }}
          className={`relative w-full h-full rounded-2xl backdrop-blur-md text-slate-100 border transition-colors duration-300 px-3 py-2 flex flex-col justify-between ${
            replayState.playing ? 'border-amber-400/55' : 'border-white/15'
          }`}
        >
          {/* Slim Luxury Header */}
          <div className="flex items-center justify-between gap-2 h-5">
            <div className="hud-drag flex items-center gap-2 cursor-grab flex-1 min-w-0">
              <GripVertical size={13} className="text-slate-500 shrink-0" />
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass}`} />
              <span dir="ltr" className="text-[11px] font-mono tabular-nums tracking-tight text-slate-300">
                <span className={replayState.playing ? 'text-amber-300 font-semibold' : 'text-slate-200'}>
                  {formatTime(current)}
                </span>
                <span className="text-slate-500 mx-1">/</span>
                <span className="text-slate-400">{formatTime(duration)}</span>
              </span>
            </div>

            <div className="hud-no-drag flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={async () => {
                  if (!showSinkMenu) {
                    try { setAudioOutputs(await listAudioOutputs()); } catch { /* ignore */ }
                  }
                  setShowSinkMenu(v => !v);
                }}
                title={activeCallSink?.label || 'مخرج المكالمة'}
                className={`p-1 rounded-lg transition-colors flex items-center gap-1 ${
                  showSinkMenu
                    ? 'bg-amber-400/20 text-amber-200'
                    : activeCallSink
                      ? 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300'
                      : 'bg-white/5 hover:bg-white/15 text-slate-400'
                }`}
              >
                <Radio size={12} />
              </button>
              <button
                type="button"
                onClick={() => closeReplayBar()}
                title="إغلاق (G3 / Esc)"
                className="p-1 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition-colors"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {/* Compact Call-Output Picker */}
          {showSinkMenu && (
            <div
              style={{ backgroundColor: '#090e1a' }}
              className="hud-no-drag hud-scroll absolute inset-x-2.5 top-9 bottom-2.5 z-40 rounded-xl border border-amber-400/25 shadow-2xl p-1.5 flex flex-col gap-1 overflow-y-auto"
            >
              <button
                type="button"
                onClick={async () => {
                  const noneChoice = { deviceId: 'none', label: 'بدون مكالمة' };
                  await replayPlayerRef.current?.resolveCallSink(noneChoice);
                  setActiveCallSink(null);
                  await window.correctorAPI?.saveCallSink(noneChoice);
                  setShowSinkMenu(false);
                }}
                className={`w-full text-right px-2.5 py-1 rounded-lg text-[11px] flex items-center justify-between shrink-0 ${
                  !activeCallSink ? 'bg-amber-500/20 text-amber-200 font-bold' : 'hover:bg-white/10 text-slate-300'
                }`}
              >
                <span>السماعة فقط</span>
                {!activeCallSink && <Check size={12} className="text-amber-300 shrink-0" />}
              </button>
              {audioOutputs
                .filter(dev => dev.deviceId !== 'default' && dev.deviceId !== 'communications')
                .map(dev => {
                  const isCurrent = activeCallSink?.deviceId === dev.deviceId || (activeCallSink?.label && activeCallSink.label === dev.label);
                  return (
                    <button
                      key={dev.deviceId}
                      type="button"
                      onClick={async () => {
                        const resolved = await replayPlayerRef.current?.resolveCallSink(dev);
                        setActiveCallSink(resolved || dev);
                        await window.correctorAPI?.saveCallSink(resolved || dev);
                        setShowSinkMenu(false);
                      }}
                      className={`w-full text-left px-2.5 py-1 rounded-lg text-[11px] flex items-center justify-between gap-2 shrink-0 ${
                        isCurrent ? 'bg-emerald-500/25 text-emerald-100 font-bold' : 'hover:bg-white/10 text-slate-200'
                      }`}
                      title={dev.label}
                    >
                      <span className="truncate flex-1" dir="ltr">{dev.label}</span>
                      {isCurrent && <Check size={12} className="text-emerald-400 shrink-0" />}
                    </button>
                  );
                })}
            </div>
          )}

          {/* Waveform Scrubber + Controls */}
          <div className="hud-no-drag flex items-center gap-2.5 h-10">
            <button
              type="button"
              disabled={duration <= 0}
              onClick={() => void toggleReplayPlayback()}
              style={{
                background: replayState.playing
                  ? 'linear-gradient(135deg, #fbbf24, #d97706)'
                  : 'linear-gradient(135deg, #34d399, #059669)',
                boxShadow: replayState.playing
                  ? '0 4px 14px -2px rgba(245, 158, 11, 0.45)'
                  : '0 4px 14px -2px rgba(16, 185, 129, 0.35)',
              }}
              className="w-8 h-8 rounded-full shrink-0 flex items-center justify-center text-slate-950 disabled:opacity-30 transition-transform active:scale-95 hover:brightness-110"
              title={replayState.playing ? 'إيقاف (Space)' : 'تشغيل (Space)'}
            >
              {replayState.playing ? (
                <Pause size={14} fill="currentColor" />
              ) : (
                <Play size={14} fill="currentColor" className="translate-x-[1px]" />
              )}
            </button>

            <div
              ref={waveformTrackRef}
              dir="ltr"
              onPointerDown={(e) => {
                if (duration <= 0) return;
                scrubbingWaveformRef.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
                seekAtClientX(e.clientX, false);
              }}
              onPointerMove={(e) => {
                if (!scrubbingWaveformRef.current) return;
                seekAtClientX(e.clientX, false);
              }}
              onPointerUp={(e) => {
                if (!scrubbingWaveformRef.current) return;
                scrubbingWaveformRef.current = false;
                try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
                seekAtClientX(e.clientX, true);
              }}
              onPointerCancel={() => {
                scrubbingWaveformRef.current = false;
              }}
              className="relative flex-1 h-8 flex items-center gap-[1.5px] cursor-pointer select-none px-0.5"
            >
              {bars.map((amp, i) => {
                const barPos = (i + 0.5) / bars.length;
                const played = barPos <= progress;
                const pct = Math.max(11, Math.min(100, Math.round(amp * 100)));
                return (
                  <span
                    key={i}
                    style={{ height: `${pct}%` }}
                    className={`flex-1 rounded-full transition-colors duration-75 ${
                      played
                        ? 'bg-gradient-to-t from-amber-500 to-amber-300 shadow-[0_0_6px_rgba(251,191,36,0.4)]'
                        : amp > 0.05
                          ? 'bg-slate-400/55 hover:bg-slate-300/80'
                          : 'bg-slate-600/35'
                    }`}
                  />
                );
              })}
              {duration > 0 && (
                <span
                  style={{ left: `${progress * 100}%` }}
                  className="pointer-events-none absolute top-0.5 bottom-0.5 w-[2px] -translate-x-1/2 rounded-full bg-amber-200 shadow-[0_0_8px_rgba(253,230,138,0.95)]"
                />
              )}
            </div>

            <button
              type="button"
              disabled={duration <= 0}
              onClick={() => {
                const st = replayPlayerRef.current?.getState();
                if (st) replayPlayerRef.current?.seek(st.currentTime - 5);
              }}
              title="-5 ثوانٍ"
              className="w-7 h-7 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-30 text-slate-200 shrink-0 flex flex-col items-center justify-center transition-colors"
            >
              <RotateCcw size={12} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // === MODE 3: FULL VISUAL REVIEW & PIN ADJUSTMENT MODAL ===
  if (mode === 'review') {
    const renderedPages = Object.keys(pageImages)
      .map(Number)
      .filter(n => Number.isInteger(n))
      .sort((a, b) => a - b);

    return (
      <div className="w-full h-full p-2">
        <div className="w-full h-full rounded-2xl bg-slate-900 text-slate-100 border border-white/15 shadow-2xl flex flex-col overflow-hidden">
          <div className="hud-drag shrink-0 px-5 py-3.5 bg-slate-950/80 border-b border-white/10 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="w-8 h-8 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                <Volume2 size={18} />
              </span>
              <div>
                <h2 className="text-base font-bold text-white">مراجعة وتعديل مواضع التصحيحات — {selectedStudent.name}</h2>
                <p className="text-xs text-slate-400">
                  {activePinClipId
                    ? 'اضغط على الكلمة داخل أي صفحة لتثبيت علامة الصوت عليها'
                    : 'اختر مقطعاً صوتياً من القائمة لتحريكه أو الاستماع له'}
                </p>
              </div>
            </div>
            <div className="hud-no-drag flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void openReviewModal()}
                className="px-3 py-1.5 rounded-xl bg-emerald-600/30 hover:bg-emerald-600/50 disabled:opacity-40 text-xs font-bold text-emerald-200 flex items-center gap-1"
              >
                <RotateCcw size={13} /> تحديث الصفحات
              </button>
              <button
                type="button"
                onClick={() => setMode('bar')}
                className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold"
              >
                رجوع للشريط
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 grid grid-cols-12 overflow-hidden">
            {/* Clips Sidebar */}
            <aside className="col-span-4 border-l border-white/10 bg-slate-950/40 p-3 overflow-y-auto space-y-2.5">
              <div className="text-xs font-bold text-slate-400">المقاطع الصوتية ({clipsCount})</div>
              {(session?.clips || []).map((clip, idx) => {
                const matchedPin = matchData?.markers?.find(m => m.clipId === clip.id);
                const isSelected = activePinClipId === clip.id;
                return (
                  <div
                    key={clip.id}
                    className={`rounded-xl p-2.5 border transition-colors ${
                      isSelected
                        ? 'border-amber-400 bg-amber-500/15'
                        : matchedPin
                          ? 'border-emerald-500/30 bg-slate-800/70'
                          : 'border-rose-500/50 bg-rose-500/10'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-white">تصحيح {idx + 1}</span>
                      <span className="text-[11px] text-slate-400">{Math.max(1, Math.round((clip.durationMs || 1000) / 1000))} ث</span>
                    </div>
                    <div className="text-xs mt-1 text-slate-300">
                      {matchedPin ? `مثبّت في صفحة ${matchedPin.pdfPage}` : 'غير مربوط بتظليل — اختر لتثبيته'}
                    </div>
                    <div className="flex items-center gap-1.5 mt-2">
                      <button
                        type="button"
                        onClick={() => void playClipAudio(clip)}
                        className="px-2 py-1 rounded-lg bg-emerald-600/80 hover:bg-emerald-600 text-xs flex items-center gap-1"
                      >
                        <Play size={12} /> {playingClipId === clip.id ? 'إيقاف' : 'سماع'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivePinClipId(isSelected ? null : clip.id)}
                        className={`px-2 py-1 rounded-lg text-xs ${
                          isSelected ? 'bg-amber-400 text-slate-950 font-bold' : 'bg-white/10 hover:bg-white/20'
                        }`}
                      >
                        {isSelected ? 'اضغط على الصفحة' : 'تحديد الموضع'}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!session) return;
                          const res = await window.correctorAPI.removeClip({ sessionKey: session.sessionKey, clipId: clip.id });
                          setSession(res.session);
                          await openReviewModal();
                        }}
                        className="p-1 rounded-lg text-rose-300 hover:bg-rose-500/20 mr-auto"
                        title="حذف المقطع"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}

              {matchData?.sourcePdfPath && (
                <div className="pt-3 border-t border-white/10 space-y-1.5">
                  <label className="block text-xs text-slate-400">عرض صفحة إضافية من المصحف:</label>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      min={1}
                      value={customPageInput}
                      onChange={e => setCustomPageInput(e.target.value)}
                      placeholder="رقم الصفحة"
                      className="w-full px-2.5 py-1 rounded-lg bg-slate-800 border border-white/15 text-xs text-white focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleLoadExtraPage()}
                      className="px-3 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold shrink-0"
                    >
                      عرض
                    </button>
                  </div>
                </div>
              )}
            </aside>

            {/* Pages Viewport */}
            <div className="col-span-8 p-4 overflow-y-auto space-y-5 bg-slate-950/60">
              {busy && (
                <div className="flex items-center justify-center py-10 gap-2 text-emerald-400">
                  <Loader2 size={20} className="animate-spin" />
                  <span className="text-sm">جاري تجهيز صفحات المصحف...</span>
                </div>
              )}
              {reviewError && !busy && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-5 text-center text-sm text-rose-200 space-y-1">
                  <div className="font-bold">تعذّر عرض صفحات المصحف</div>
                  <div className="text-xs text-rose-300">{reviewError}</div>
                </div>
              )}
              {renderedPages.length === 0 && !busy && !reviewError && (
                <div className="rounded-xl border border-white/10 bg-slate-900/70 p-6 text-center text-sm text-slate-300">
                  اختر رقم صفحة من القائمة لعرضها أو تأكد من ربط مصحف الطالب.
                </div>
              )}
              {renderedPages.map(pageNum => {
                const img = pageImages[String(pageNum)]?.imageDataUrl;
                const pins = (matchData?.markers || []).filter(m => m.pdfPage === pageNum);
                if (!img) return null;
                return (
                  <div key={pageNum} className="space-y-1.5">
                    <div className="text-xs font-bold text-slate-400 text-center">صفحة {pageNum}</div>
                    <div
                      onClick={(e) => void handlePageImageClick(pageNum, e)}
                      className={`relative w-full rounded-xl overflow-hidden border border-white/15 bg-white ${
                        activePinClipId ? 'cursor-crosshair ring-2 ring-amber-400' : ''
                      }`}
                    >
                      <img src={img} alt={`Page ${pageNum}`} className="w-full h-auto block" />
                      {pins.map(pin => (
                        <button
                          key={pin.clipId}
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void playClipAudio({ id: pin.clipId, fileName: pin.audioFileName });
                          }}
                          style={{ left: `${pin.xPercent}%`, top: `${pin.yPercent}%`, transform: 'translate(-50%, -85%)' }}
                          className={`absolute w-8 h-8 rounded-full border-2 border-white flex items-center justify-center shadow-lg transition-transform hover:scale-110 ${
                            playingClipId === pin.clipId ? 'bg-rose-500 scale-125' : 'bg-emerald-500'
                          }`}
                          title="تشغيل التصحيح"
                        >
                          <Volume2 size={15} className="text-white" />
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {alertBanner && <div className="shrink-0 px-5 pb-2">{alertBanner}</div>}
          <div className="shrink-0 px-5 py-3 bg-slate-950/90 border-t border-white/10 flex items-center justify-between gap-3">
            <span className="text-xs text-emerald-300 font-semibold">{statusMsg}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExport('html')}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs font-bold flex items-center gap-1.5 border border-white/15"
              >
                <FileCode2 size={15} /> حفظ ونسخ HTML
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExport('web_link')}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-bold text-white flex items-center gap-1.5 shadow-lg shadow-emerald-600/20"
              >
                <Link2 size={15} /> رفع ونسخ الرابط
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // === MODE 2: COMPACT FLOATING HUD BAR ===
  return (
    <div
      className="w-full h-full p-4"
      onContextMenu={(e) => {
        e.preventDefault();
        void window.correctorAPI?.showContextMenu();
      }}
    >
      <div
        style={{
          boxShadow: '0 10px 24px -6px rgba(2, 6, 23, 0.55), 0 4px 12px -4px rgba(16, 185, 129, 0.12)',
          background: 'linear-gradient(155deg, rgba(30, 41, 59, 0.94), rgba(15, 23, 42, 0.97))',
        }}
        className="relative w-full h-full rounded-2xl backdrop-blur-md text-slate-100 border border-white/15 flex flex-col justify-between p-3"
      >
        {/* Draggable Top Bar + Student Picker */}
        <div className="flex items-center justify-between gap-2">
          <div className="hud-drag flex items-center gap-1.5 cursor-grab flex-1 min-w-0">
            <GripVertical size={15} className="text-slate-500 shrink-0" />
            <UserCheck size={15} className={selectedStudent.sourcePdfPath ? 'text-emerald-400 shrink-0' : 'text-amber-400 shrink-0'} />
            <div className="relative flex-1 min-w-0 hud-no-drag">
              <select
                value={selectedStudent.id || selectedStudent.name}
                disabled={isRecording || recordingTransition || busy}
                onChange={(e) => {
                  const found = students.find(s => (s.id || s.name) === e.target.value);
                  if (found) {
                    setManualLock(true);
                    setSelectedStudent({ id: found.id, name: found.name, sourcePdfPath: found.sourcePdfPath });
                    void syncSessionForStudent({ id: found.id, name: found.name, sourcePdfPath: found.sourcePdfPath });
                  }
                }}
                className="w-full appearance-none bg-white/10 hover:bg-white/15 text-xs font-bold text-white rounded-lg py-1 pr-2.5 pl-6 truncate cursor-pointer focus:outline-none"
                title={selectedStudent.sourcePdfPath || 'اختر الطالب'}
              >
                {!students.some(st => (st.id || st.name) === (selectedStudent.id || selectedStudent.name)) && (
                  <option value={selectedStudent.id || selectedStudent.name} className="bg-slate-900 text-white">
                    {selectedStudent.name}
                  </option>
                )}
                {students.map(st => (
                  <option key={st.id} value={st.id} className="bg-slate-900 text-white">
                    {st.name}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="absolute left-1.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </div>
            {manualLock && (
              <button
                type="button"
                onClick={() => setManualLock(false)}
                className="hud-no-drag text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0"
                title="العودة للاكتشاف التلقائي من نافذة Xodo/Acrobat"
              >
                تلقائي
              </button>
            )}
          </div>

          <div className="hud-no-drag flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={isRecording || recordingTransition}
              onClick={async () => {
                setShowUpdateMenu(false);
                if (!showMicMenu) {
                  try { setAudioInputs(await listAudioInputs()); } catch { /* ignore */ }
                }
                setShowMicMenu(v => !v);
              }}
              className={`px-1.5 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 max-w-[92px] truncate ${
                showMicMenu ? 'bg-emerald-500/25 text-emerald-200' : 'bg-white/5 hover:bg-white/15 text-slate-300'
              }`}
              title={`المايك الحالي: ${activeMic?.label || 'الافتراضي'} — اضغط للتغيير`}
            >
              <Mic size={11} className="text-emerald-400 shrink-0" />
              <span className="truncate">
                {(activeMic?.label || 'المايك')
                  .replace(/^(Default|Communications)\s*-\s*/i, '')
                  .replace(/\s*\([^)]*\)/g, '')
                  .trim() || 'المايك'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowMicMenu(false);
                setShowUpdateMenu(v => !v);
                void checkAppUpdates();
              }}
              className={`relative p-1.5 rounded-lg transition-colors ${
                showUpdateMenu ? 'bg-indigo-500/25 text-indigo-200' : 'hover:bg-white/10 text-slate-400 hover:text-white'
              }`}
              title={
                updateInfo?.status === 'available'
                  ? `تحديث جديد متاح (${updateInfo.latest})`
                  : updateInfo?.current
                  ? `تحديثات البرنامج (v${updateInfo.current})`
                  : 'تحديثات البرنامج'
              }
            >
              {checkingUpdate ? <Loader2 size={13} className="animate-spin text-indigo-300" /> : <Bell size={13} />}
              {updateInfo?.status === 'available' && (
                <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400 ring-2 ring-slate-900 animate-pulse" />
              )}
            </button>
            {devStatus?.available && (
              <button
                type="button"
                disabled={togglingDev}
                onClick={async () => {
                  if (togglingDev || !window.correctorAPI?.devModeToggle) return;
                  setTogglingDev(true);
                  setShowMicMenu(false);
                  setShowUpdateMenu(false);
                  try {
                    const res = await window.correctorAPI.devModeToggle();
                    if (!res?.ok && !res?.canceled) {
                      flashStatus(res?.error || 'تعذر تشغيل وضع التطوير.');
                    } else if (!res?.relaunching) {
                      const next = await window.correctorAPI.devModeStatus?.();
                      if (next) setDevStatus(next);
                    }
                  } catch {
                    flashStatus('تعذر تشغيل وضع التطوير.');
                  } finally {
                    setTogglingDev(false);
                  }
                }}
                className={`relative p-1.5 rounded-lg transition-colors disabled:opacity-60 ${
                  devStatus.active ? 'bg-indigo-500/30 text-indigo-200' : 'hover:bg-white/10 text-slate-400 hover:text-white'
                }`}
                title={
                  devStatus.active
                    ? devStatus.mainOutdated
                      ? 'تحديث محرك التشغيل بالكود الجديد بدون بناء'
                      : 'وضع المطور نشط — اضغط للعودة للنسخة المثبتة'
                    : 'تشغيل وضع المطور (بدون بناء)'
                }
              >
                {togglingDev
                  ? <Loader2 size={13} className="animate-spin text-indigo-300" />
                  : devStatus.active && devStatus.mainOutdated
                  ? <RefreshCw size={13} className="text-amber-300" />
                  : <Code2 size={13} />}
                {devStatus.active && devStatus.mainOutdated && !togglingDev && (
                  <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400 ring-2 ring-slate-900 animate-pulse" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => void window.correctorAPI?.trackerToggle?.(manualLock ? { student: selectedStudent } : undefined)}
              className={`relative p-1.5 rounded-lg transition-colors ${
                trackerAlertPulse
                  ? 'bg-rose-500/35 text-rose-100 animate-pulse'
                  : trackerActive
                    ? 'bg-emerald-500/25 text-emerald-300'
                    : 'bg-white/5 hover:bg-white/15 text-slate-300'
              }`}
              title="متتبع التسميع (G2)"
            >
              <BookOpen size={14} />
              {trackerActive && trackerMistakeCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5 rounded-full bg-rose-500 text-white text-[8px] font-bold flex items-center justify-center">
                  {trackerMistakeCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => openReplayBar(false)}
              className="p-1.5 rounded-lg bg-amber-400/15 hover:bg-amber-400/25 text-amber-300 transition-colors"
              title="إسماع الطالب (G3)"
            >
              <AudioLines size={14} />
            </button>
            <button
              type="button"
              onClick={() => void window.correctorAPI?.openOutputFolder()}
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
              title="فتح مجلد الحفظ"
            >
              <FolderOpen size={14} />
            </button>
            <button
              type="button"
              onClick={() => { setShowMicMenu(false); setShowUpdateMenu(false); setMode('pill'); }}
              className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white"
              title="تصغير لكبسولة جانبية"
            >
              <Minimize2 size={14} />
            </button>
          </div>
        </div>

        {/* Inline Mic Switcher Overlay */}
        {showMicMenu && (
          <div
            style={{ backgroundColor: '#0b1220' }}
            className="hud-no-drag hud-scroll absolute inset-x-2.5 top-11 bottom-2.5 z-40 rounded-xl border border-emerald-400/25 shadow-2xl p-2 flex flex-col gap-1 overflow-y-auto"
          >
            <div className="text-[11px] font-bold text-slate-300 px-1 pb-1 border-b border-white/10 flex items-center justify-between shrink-0">
              <span>اختر المايكروفون</span>
              <button type="button" onClick={() => setShowMicMenu(false)} className="text-slate-400 hover:text-white px-1">✕</button>
            </div>
            {audioInputs.map(dev => {
              const isCurrent = activeMic?.deviceId === dev.deviceId || (activeMic?.label && activeMic.label === dev.label);
              return (
                <button
                  key={dev.deviceId}
                  type="button"
                  onClick={async () => {
                    if (!recorderRef.current) recorderRef.current = new Mp3VoiceRecorder();
                    const next = await recorderRef.current.switchMic(dev).catch(() => null);
                    setActiveMic(next || dev);
                    await window.correctorAPI?.saveMic(next || dev);
                    setShowMicMenu(false);
                    flashStatus(`المايك: ${(next || dev).label}`, 2800);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] flex items-center justify-between gap-2 shrink-0 ${
                    isCurrent ? 'bg-emerald-600/35 text-emerald-100 font-bold border border-emerald-400/30' : 'hover:bg-white/10 text-slate-200'
                  }`}
                  title={dev.label}
                >
                  <span className="truncate flex-1" dir="ltr">{dev.label}</span>
                  {isCurrent && <Check size={12} className="text-emerald-400 shrink-0" />}
                </button>
              );
            })}
          </div>
        )}

        {/* Inline Commit-Based Update Overlay */}
        {showUpdateMenu && (
          <div
            style={{ backgroundColor: '#0b1220' }}
            className="hud-no-drag absolute inset-x-2.5 top-11 bottom-2.5 z-40 rounded-xl border border-indigo-400/30 shadow-2xl p-2.5 flex flex-col justify-between"
          >
            <div className="text-[11px] font-bold text-slate-200 pb-1 border-b border-white/10 flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <span>تحديثات البرنامج</span>
                {updateInfo?.current && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-slate-300 font-mono" dir="ltr">
                    v{updateInfo.current}
                  </span>
                )}
              </span>
              <button type="button" onClick={() => setShowUpdateMenu(false)} className="text-slate-400 hover:text-white px-1">✕</button>
            </div>
            <div className="flex items-center justify-between gap-2 my-auto">
              <span className="text-[11px] text-slate-300 leading-tight">
                {checkingUpdate
                  ? 'جارٍ البحث عن تحديثات...'
                  : updateInfo?.status === 'available'
                  ? `تحديث جديد متاح (v${updateInfo.latest})`
                  : updateInfo?.status === 'up-to-date'
                  ? 'البرنامج محدّث لآخر إصدار.'
                  : 'تعذر التحقق من GitHub حالياً.'}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={checkingUpdate || startingUpdate}
                  onClick={() => void checkAppUpdates()}
                  className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-40 text-slate-200"
                  title="إعادة فحص التحديثات"
                >
                  <RefreshCw size={12} className={checkingUpdate ? 'animate-spin' : ''} />
                </button>
                {updateInfo?.status === 'available' && !checkingUpdate && (
                  <button
                    type="button"
                    disabled={startingUpdate}
                    onClick={async () => {
                      setStartingUpdate(true);
                      try {
                        const res = await window.correctorAPI?.startUpdate?.();
                        if (!res?.started) flashStatus('تعذر تشغيل التحديث', 3000);
                      } finally {
                        setStartingUpdate(false);
                      }
                    }}
                    className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-[11px] font-bold"
                  >
                    {startingUpdate ? 'جارٍ التشغيل...' : 'تحديث'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Main Controls */}
        <div className="flex items-center gap-1.5 my-1">
          <button
            type="button"
            disabled={busy || (recordingTransition && !preparingRecordingRef.current)}
            onClick={() => void toggleRecording()}
            className={`flex-1 min-w-0 py-2 px-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 transition-all ${
              isRecording
                ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse shadow-lg shadow-rose-600/30'
                : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-lg shadow-emerald-600/20'
            }`}
          >
            {isRecording ? <Square size={14} fill="currentColor" /> : <Mic size={15} />}
            <span className="truncate">{recordingTransition ? 'لحظة...' : isRecording ? `إيقاف (${recordSeconds}ث)` : 'تسجيل (F20)'}</span>
          </button>

          <button
            type="button"
            disabled={busy || isRecording || clipsCount === 0}
            onClick={() => void handleUndoLast()}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-35 text-slate-200 shrink-0"
            title="تراجع عن آخر تسجيل (F22 أو Ctrl+Z)"
          >
            <RotateCcw size={14} />
          </button>

          <button
            type="button"
            disabled={busy || isRecording || redoCount === 0}
            onClick={() => void handleRedoLast()}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-35 text-slate-200 shrink-0"
            title="إعادة التسجيل المتراجع عنه (F21 أو Ctrl+Y / Ctrl+Shift+Z)"
          >
            <RotateCw size={14} />
          </button>

          <button
            type="button"
            disabled={busy || isRecording}
            onClick={() => void openReviewModal()}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-35 text-sky-300 shrink-0"
            title="معاينة وتعديل المواضع"
          >
            <Eye size={14} />
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExport('web_link')}
            className="py-2 px-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-35 text-slate-950 font-bold text-xs flex items-center gap-1 shrink-0"
            title="إنهاء ونسخ رابط المصحف الصوتي (F17)"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
            <span>رابط</span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExport('html')}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-35 text-amber-300 shrink-0"
            title="حفظ ونسخ ملف HTML تفاعلي"
          >
            <FileCode2 size={14} />
          </button>
        </div>

        {/* Footer Info Line */}
        {alertBanner}
        <div className="flex items-center justify-between text-[11px] text-slate-400 px-0.5">
          <span className="font-semibold text-emerald-300 truncate">{hasRecordingAlert ? '' : statusMsg || (selectedStudent.sourcePdfPath ? 'جاهز — مرتبط بالمصحف' : 'افتح مصحف الطالب لبدء التسجيل')}</span>
          <span className="shrink-0 font-bold text-slate-200">التسجيلات: {clipsCount}</span>
        </div>
      </div>
    </div>
  );
}
