export interface ReplaySnapshot {
  samples: Float32Array;
  sampleRate: number;
  durationSeconds: number;
  bars: number[];
  wavBytes: Uint8Array;
  hasSpeech: boolean;
}

export declare const DEFAULT_SAMPLE_RATE: number;
export declare const DEFAULT_MAX_SECONDS: number;
export declare const DEFAULT_BAR_COUNT: number;
export declare const SPEECH_FLOOR: number;

export declare function buildWavBytes(int16Samples: Int16Array, sampleRate?: number): Uint8Array;
export declare function extractWaveformBars(samples: Float32Array, barCount?: number): number[];

export declare class StudentReplayBuffer {
  readonly sampleRate: number;
  readonly maxSeconds: number;
  readonly capacity: number;
  constructor(sampleRate?: number, maxSeconds?: number);
  clear(): void;
  pushFloat32Samples(samples: Float32Array): void;
  pushPcm16Bytes(bytes: Uint8Array): void;
  getDurationSeconds(): number;
  getOrderedSamples(): Float32Array;
  getLiveWaveform(barCount?: number): number[];
  captureSnapshot(barCount?: number): ReplaySnapshot;
}
