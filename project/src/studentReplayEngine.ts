import { StudentReplayBuffer, type ReplaySnapshot } from '../core/student-replay-buffer.mjs';

export { StudentReplayBuffer, type ReplaySnapshot };

export interface AudioOutputDevice {
  deviceId: string;
  label: string;
}

export interface ReplayPlaybackState {
  playing: boolean;
  currentTime: number;
  duration: number;
  hasCallSink: boolean;
  callSinkLabel: string;
}

function stripDevicePrefix(label: string): string {
  return String(label || '')
    .replace(/^(Default|Communications)\s*-\s*/i, '')
    .trim()
    .toLowerCase();
}

export async function listAudioOutputs(): Promise<AudioOutputDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devs = await navigator.mediaDevices.enumerateDevices();
  return devs
    .filter(d => d.kind === 'audiooutput')
    .map((d, idx) => ({
      deviceId: d.deviceId,
      label: d.label || `Speaker ${idx + 1}`,
    }));
}

export function findPreferredCallSink(
  outputs: AudioOutputDevice[],
  preferred?: { deviceId?: string; label?: string } | null
): AudioOutputDevice | null {
  if (outputs.length === 0) return null;

  const prefId = (preferred?.deviceId || '').trim();
  const prefLabel = (preferred?.label || '').trim().toLowerCase();

  if (prefId === 'none') return null;

  if (prefId || prefLabel) {
    if (prefId && prefId !== 'default' && prefId !== 'communications') {
      const byId = outputs.find(d => d.deviceId === prefId);
      if (byId) return byId;
    }
    if (prefLabel) {
      const exact = outputs.find(d => d.label.toLowerCase() === prefLabel);
      if (exact) return exact;
      const clean = stripDevicePrefix(prefLabel);
      const bySub = outputs.find(d => stripDevicePrefix(d.label).includes(clean));
      if (bySub) return bySub;
    }
  }

  const nonDefault = outputs.filter(d => d.deviceId !== 'default' && d.deviceId !== 'communications');
  const pool = nonDefault.length > 0 ? nonDefault : outputs;

  const vmInput = pool.find(d => /voicemeeter\s+input\b/i.test(d.label) && !/aux/i.test(d.label));
  if (vmInput) return vmInput;

  const macVirtual = pool.find(d => /blackhole|vb-cable|cable\s+input|loopback|soundflower/i.test(d.label));
  if (macVirtual) return macVirtual;

  return null;
}

export class DualCallAudioPlayer {
  private localAudio: HTMLAudioElement | null = null;
  private callAudio: HTMLAudioElement | null = null;
  private blobUrl: string | null = null;
  private duration = 0;
  private pendingStartTime = 0;
  private playing = false;
  private callSink: AudioOutputDevice | null = null;
  private sharedDefault = false;
  private rafId: number | null = null;
  private onProgressCb: ((state: ReplayPlaybackState) => void) | null = null;
  private onRoutingChangeCb: ((active: boolean, isolateLocalMonitoring: boolean) => void) | null = null;

  constructor(opts?: {
    onProgress?: (state: ReplayPlaybackState) => void;
    onRoutingChange?: (active: boolean, isolateLocalMonitoring: boolean) => void;
  }) {
    this.onProgressCb = opts?.onProgress || null;
    this.onRoutingChangeCb = opts?.onRoutingChange || null;
  }

  getState(): ReplayPlaybackState {
    const rawTime = this.localAudio ? this.localAudio.currentTime : 0;
    const currentTime = this.pendingStartTime > 0 && (!this.localAudio || this.localAudio.readyState === 0)
      ? this.pendingStartTime
      : rawTime;
    return {
      playing: this.playing,
      currentTime,
      duration: this.duration,
      hasCallSink: Boolean(this.callSink),
      callSinkLabel: this.callSink?.label || '',
    };
  }

  async resolveCallSink(preferred?: { deviceId?: string; label?: string } | null): Promise<AudioOutputDevice | null> {
    const outputs = await listAudioOutputs();
    this.callSink = findPreferredCallSink(outputs, preferred);
    const defaultDev = outputs.find(d => d.deviceId === 'default');
    this.sharedDefault = Boolean(
      this.callSink &&
      defaultDev &&
      stripDevicePrefix(defaultDev.label) === stripDevicePrefix(this.callSink.label)
    );
    return this.callSink;
  }

  loadSnapshot(snapshot: ReplaySnapshot, initialTimeSeconds = 0): void {
    this.stop();
    this.revokeBlob();

    const copy = new Uint8Array(snapshot.wavBytes.byteLength);
    copy.set(snapshot.wavBytes);
    const blob = new Blob([copy.buffer], { type: 'audio/wav' });
    this.blobUrl = URL.createObjectURL(blob);
    this.duration = snapshot.durationSeconds;
    const startAt = Number.isFinite(initialTimeSeconds)
      ? Math.max(0, Math.min(this.duration, initialTimeSeconds))
      : 0;
    this.pendingStartTime = startAt;

    const local = new Audio(this.blobUrl);
    local.preload = 'auto';
    local.onloadedmetadata = () => {
      if (this.pendingStartTime > 0 && this.localAudio === local) {
        const target = Math.max(0, Math.min(this.duration, this.pendingStartTime));
        this.pendingStartTime = 0;
        try { local.currentTime = target; } catch { /* ignore */ }
        if (this.callAudio) {
          try { this.callAudio.currentTime = target; } catch { /* ignore */ }
        }
        this.emitProgress();
      }
    };
    local.onended = () => {
      this.finishPlayback();
    };
    this.localAudio = local;

    if (this.callSink && !this.sharedDefault) {
      const call = new Audio(this.blobUrl);
      call.preload = 'auto';
      const sinkAware = call as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof sinkAware.setSinkId === 'function') {
        void sinkAware.setSinkId(this.callSink.deviceId).catch(() => {});
      }
      call.onloadedmetadata = () => {
        if (this.callAudio === call && this.localAudio) {
          const target = this.pendingStartTime > 0 ? this.pendingStartTime : this.localAudio.currentTime;
          try { call.currentTime = Math.max(0, Math.min(this.duration, target)); } catch { /* ignore */ }
        }
      };
      this.callAudio = call;
    } else {
      this.callAudio = null;
    }

    if (startAt > 0) {
      try { local.currentTime = startAt; } catch { /* ignore */ }
    }
    this.emitProgress();
  }

  async play(fromSeconds?: number): Promise<void> {
    if (!this.localAudio) return;
    if (typeof fromSeconds === 'number' && Number.isFinite(fromSeconds)) {
      this.pendingStartTime = 0;
      const clamped = Math.max(0, Math.min(this.duration, fromSeconds));
      this.localAudio.currentTime = clamped;
      if (this.callAudio) this.callAudio.currentTime = clamped;
    } else if (this.pendingStartTime > 0) {
      const clamped = Math.max(0, Math.min(this.duration, this.pendingStartTime));
      this.pendingStartTime = 0;
      this.localAudio.currentTime = clamped;
      if (this.callAudio) this.callAudio.currentTime = clamped;
    } else if (this.localAudio.currentTime >= Math.max(0, this.duration - 0.08)) {
      this.localAudio.currentTime = 0;
      if (this.callAudio) this.callAudio.currentTime = 0;
    }

    if (this.callSink) {
      this.onRoutingChangeCb?.(true, !this.sharedDefault);
    }

    this.playing = true;
    this.startProgressLoop();

    try {
      const plays: Array<Promise<void>> = [this.localAudio.play()];
      if (this.callAudio) {
        this.callAudio.currentTime = this.localAudio.currentTime;
        plays.push(this.callAudio.play().catch(() => {}));
      }
      await Promise.all(plays);
    } catch {
      this.pause();
    }
    this.emitProgress();
  }

  pause(): void {
    if (!this.playing && !this.localAudio) return;
    this.playing = false;
    this.stopProgressLoop();
    try { this.localAudio?.pause(); } catch { /* ignore */ }
    try { this.callAudio?.pause(); } catch { /* ignore */ }
    if (this.callSink) {
      this.onRoutingChangeCb?.(false, !this.sharedDefault);
    }
    this.emitProgress();
  }

  seek(seconds: number): void {
    if (!this.localAudio) return;
    const clamped = Math.max(0, Math.min(this.duration, seconds));
    this.pendingStartTime = this.localAudio.readyState === 0 ? clamped : 0;
    try { this.localAudio.currentTime = clamped; } catch { /* ignore */ }
    if (this.callAudio) {
      try { this.callAudio.currentTime = clamped; } catch { /* ignore */ }
    }
    this.emitProgress();
  }

  stop(): void {
    this.pendingStartTime = 0;
    this.pause();
    if (this.localAudio) {
      this.localAudio.currentTime = 0;
    }
    if (this.callAudio) {
      this.callAudio.currentTime = 0;
    }
    this.emitProgress();
  }

  dispose(): void {
    this.stop();
    if (this.localAudio) {
      this.localAudio.onended = null;
      this.localAudio = null;
    }
    this.callAudio = null;
    this.revokeBlob();
  }

  private finishPlayback(): void {
    this.playing = false;
    this.stopProgressLoop();
    try { this.callAudio?.pause(); } catch { /* ignore */ }
    if (this.localAudio) this.localAudio.currentTime = this.duration;
    if (this.callAudio) this.callAudio.currentTime = this.duration;
    if (this.callSink) {
      this.onRoutingChangeCb?.(false, !this.sharedDefault);
    }
    this.emitProgress();
  }

  private revokeBlob(): void {
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }

  private startProgressLoop(): void {
    this.stopProgressLoop();
    const tick = () => {
      if (!this.playing) return;
      this.emitProgress();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopProgressLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private emitProgress(): void {
    this.onProgressCb?.(this.getState());
  }
}

export class LoopbackFallbackCapture {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private active = false;

  isActive(): boolean {
    return this.active;
  }

  async start(onSamples: (samples: Float32Array) => void): Promise<boolean> {
    if (this.active) return true;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
      stream.getVideoTracks().forEach(t => t.stop());
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) {
        stream.getTracks().forEach(t => t.stop());
        return false;
      }

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: 24000 });
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev) => {
        if (!this.active) return;
        const input = ev.inputBuffer.getChannelData(0);
        onSamples(new Float32Array(input));
      };
      source.connect(processor);
      processor.connect(ctx.destination);

      this.stream = stream;
      this.ctx = ctx;
      this.source = source;
      this.processor = processor;
      this.active = true;
      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  stop(): void {
    this.active = false;
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
