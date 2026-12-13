export const DEFAULT_SAMPLE_RATE = 24000;
export const DEFAULT_MAX_SECONDS = 30;
export const DEFAULT_BAR_COUNT = 90;
export const SPEECH_FLOOR = 0.004;

export function buildWavBytes(int16Samples, sampleRate = DEFAULT_SAMPLE_RATE) {
    const dataByteLength = int16Samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataByteLength);
    const view = new DataView(buffer);

    const writeAscii = (offset, text) => {
        for (let i = 0; i < text.length; i++) {
            view.setUint8(offset + i, text.charCodeAt(i));
        }
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataByteLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataByteLength, true);

    const outBytes = new Uint8Array(buffer);
    let byteOffset = 44;
    for (let i = 0; i < int16Samples.length; i++) {
        const s = int16Samples[i];
        outBytes[byteOffset++] = s & 0xFF;
        outBytes[byteOffset++] = (s >> 8) & 0xFF;
    }
    return outBytes;
}

export function extractWaveformBars(samples, barCount = DEFAULT_BAR_COUNT) {
    const count = Math.max(1, barCount);
    const bars = new Array(count).fill(0);
    if (!samples || samples.length === 0) return bars;

    let globalMax = 0;
    for (let i = 0; i < samples.length; i++) {
        const a = Math.abs(samples[i]);
        if (a > globalMax) globalMax = a;
    }
    if (globalMax < SPEECH_FLOOR) return bars;

    const normFloor = Math.max(globalMax, 0.035);
    const step = samples.length / count;

    for (let b = 0; b < count; b++) {
        const start = Math.floor(b * step);
        const end = Math.min(samples.length, Math.max(start + 1, Math.floor((b + 1) * step)));
        let peak = 0;
        for (let i = start; i < end; i++) {
            const a = Math.abs(samples[i]);
            if (a > peak) peak = a;
        }
        if (peak < SPEECH_FLOOR) {
            bars[b] = 0;
        } else {
            const ratio = Math.min(1, peak / normFloor);
            bars[b] = Number(Math.pow(ratio, 0.58).toFixed(3));
        }
    }
    return bars;
}

export class StudentReplayBuffer {
    constructor(sampleRate = DEFAULT_SAMPLE_RATE, maxSeconds = DEFAULT_MAX_SECONDS) {
        this.sampleRate = sampleRate;
        this.maxSeconds = maxSeconds;
        this.capacity = sampleRate * maxSeconds;
        this.ring = new Float32Array(this.capacity);
        this.writeIndex = 0;
        this.filled = 0;
    }

    clear() {
        this.ring.fill(0);
        this.writeIndex = 0;
        this.filled = 0;
    }

    pushFloat32Samples(samples) {
        if (!samples || samples.length === 0) return;
        const len = samples.length;
        if (len >= this.capacity) {
            const tail = samples.subarray(len - this.capacity);
            this.ring.set(tail, 0);
            this.writeIndex = 0;
            this.filled = this.capacity;
            return;
        }

        const firstPart = Math.min(len, this.capacity - this.writeIndex);
        this.ring.set(samples.subarray(0, firstPart), this.writeIndex);
        const remaining = len - firstPart;
        if (remaining > 0) {
            this.ring.set(samples.subarray(firstPart), 0);
        }
        this.writeIndex = (this.writeIndex + len) % this.capacity;
        this.filled = Math.min(this.capacity, this.filled + len);
    }

    pushPcm16Bytes(bytes) {
        if (!bytes || bytes.length < 2) return;
        const sampleCount = Math.floor(bytes.length / 2);
        const floats = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
            const lo = bytes[i * 2];
            const hi = bytes[i * 2 + 1];
            let val = (hi << 8) | lo;
            if (val & 0x8000) val -= 0x10000;
            floats[i] = val / 32768.0;
        }
        this.pushFloat32Samples(floats);
    }

    getDurationSeconds() {
        return this.filled / this.sampleRate;
    }

    getOrderedSamples() {
        if (this.filled === 0) return new Float32Array(0);
        const out = new Float32Array(this.filled);
        if (this.filled < this.capacity) {
            out.set(this.ring.subarray(0, this.filled), 0);
        } else {
            const tailLen = this.capacity - this.writeIndex;
            out.set(this.ring.subarray(this.writeIndex), 0);
            if (this.writeIndex > 0) {
                out.set(this.ring.subarray(0, this.writeIndex), tailLen);
            }
        }
        return out;
    }

    getLiveWaveform(barCount = DEFAULT_BAR_COUNT) {
        return extractWaveformBars(this.getOrderedSamples(), barCount);
    }

    captureSnapshot(barCount = DEFAULT_BAR_COUNT) {
        const samples = this.getOrderedSamples();
        const durationSeconds = samples.length / this.sampleRate;
        if (samples.length === 0) {
            return {
                samples,
                sampleRate: this.sampleRate,
                durationSeconds: 0,
                bars: new Array(barCount).fill(0),
                wavBytes: buildWavBytes(new Int16Array(0), this.sampleRate),
                hasSpeech: false,
            };
        }

        let maxAmp = 0;
        for (let i = 0; i < samples.length; i++) {
            const a = Math.abs(samples[i]);
            if (a > maxAmp) maxAmp = a;
        }

        const hasSpeech = maxAmp >= SPEECH_FLOOR;
        const gain = hasSpeech ? Math.min(0.88 / maxAmp, 3.5) : 1.0;
        const int16 = new Int16Array(samples.length);
        for (let i = 0; i < samples.length; i++) {
            const scaled = Math.max(-1, Math.min(1, samples[i] * gain));
            int16[i] = Math.round(scaled * 32767);
        }

        return {
            samples,
            sampleRate: this.sampleRate,
            durationSeconds,
            bars: extractWaveformBars(samples, barCount),
            wavBytes: buildWavBytes(int16, this.sampleRate),
            hasSpeech,
        };
    }
}
