const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  PKT_AUDIO,
  PKT_STATUS,
  consumePacketFrames,
} = require('../core/student-audio-bridge');

let bufferModPromise = null;
function loadBufferMod() {
  if (!bufferModPromise) bufferModPromise = import('../core/student-replay-buffer.mjs');
  return bufferModPromise;
}

test('StudentReplayBuffer keeps rolling 30-second window and freezes normalized snapshot', async () => {
  const { StudentReplayBuffer } = await loadBufferMod();
  const sampleRate = 100; // small test rate for deterministic 30s test
  const buf = new StudentReplayBuffer(sampleRate, 30);

  // Push 40 seconds of audio: first 10s quiet (0.01), last 30s louder (0.25)
  const first10 = new Float32Array(sampleRate * 10);
  first10.fill(0.01);
  buf.pushFloat32Samples(first10);

  const last30 = new Float32Array(sampleRate * 30);
  for (let i = 0; i < last30.length; i++) {
    last30[i] = i < sampleRate * 15 ? 0.05 : 0.25;
  }
  buf.pushFloat32Samples(last30);

  assert.equal(buf.getDurationSeconds(), 30);

  const snap = buf.captureSnapshot(60);
  assert.equal(snap.durationSeconds, 30);
  assert.equal(snap.hasSpeech, true);
  assert.equal(snap.bars.length, 60);
  assert.ok(snap.bars[5] < snap.bars[50], 'later louder half should produce taller waveform bars');

  // Verify valid RIFF/WAVE header and exact byte count
  const headerAscii = String.fromCharCode(...snap.wavBytes.subarray(0, 4)) + String.fromCharCode(...snap.wavBytes.subarray(8, 12));
  assert.equal(headerAscii, 'RIFFWAVE');
  assert.equal(snap.wavBytes.length, 44 + sampleRate * 30 * 2);

  // Pushing silent samples afterwards should NOT mutate already-captured snapshot
  const snapBarsBefore = [...snap.bars];
  buf.pushFloat32Samples(new Float32Array(sampleRate * 5));
  assert.deepEqual(snap.bars, snapBarsBefore);
});

test('StudentReplayBuffer decodes little-endian Int16 PCM bytes accurately', async () => {
  const { StudentReplayBuffer } = await loadBufferMod();
  const buf = new StudentReplayBuffer(24000, 30);
  const pcm = new Uint8Array(4);
  // +16384 (~0.5) and -16384 (~-0.5)
  pcm[0] = 0x00; pcm[1] = 0x40;
  pcm[2] = 0x00; pcm[3] = 0xC0;

  buf.pushPcm16Bytes(pcm);
  const samples = buf.getOrderedSamples();
  assert.equal(samples.length, 2);
  assert.ok(Math.abs(samples[0] - 0.5) < 0.001);
  assert.ok(Math.abs(samples[1] + 0.5) < 0.001);
});

test('extractWaveformBars returns flat zero bars for silent buffers', async () => {
  const { extractWaveformBars } = await loadBufferMod();
  const bars = extractWaveformBars(new Float32Array(2400), 30);
  assert.equal(bars.length, 30);
  assert.ok(bars.every(v => v === 0));
});

test('buildWavBytes writes valid PCM WAV payload', async () => {
  const { buildWavBytes } = await loadBufferMod();
  const wav = buildWavBytes(new Int16Array([1000, -1000, 500]), 24000);
  assert.equal(wav.length, 44 + 6);
  assert.equal(String.fromCharCode(...wav.subarray(36, 40)), 'data');
});

test('consumePacketFrames handles split chunks and mixed audio/status frames', () => {
  const statusJson = Buffer.from(JSON.stringify({ type: 'status', state: 'capturing', pid: 4242 }), 'utf8');
  const statusHeader = Buffer.alloc(5);
  statusHeader[0] = PKT_STATUS;
  statusHeader.writeUInt32LE(statusJson.length, 1);

  const audioBytes = Buffer.from([1, 2, 3, 4, 5, 6]);
  const audioHeader = Buffer.alloc(5);
  audioHeader[0] = PKT_AUDIO;
  audioHeader.writeUInt32LE(audioBytes.length, 1);

  const combined = Buffer.concat([statusHeader, statusJson, audioHeader, audioBytes]);
  const part1 = combined.subarray(0, 11);
  const part2 = combined.subarray(11);

  const first = consumePacketFrames(Buffer.alloc(0), part1);
  assert.equal(first.packets.length, 0);
  assert.equal(first.remainder.length, 11);

  const second = consumePacketFrames(first.remainder, part2);
  assert.equal(second.packets.length, 2);
  assert.equal(second.remainder.length, 0);
  assert.equal(second.packets[0].type, PKT_STATUS);
  assert.equal(JSON.parse(second.packets[0].payload.toString('utf8')).pid, 4242);
  assert.equal(second.packets[1].type, PKT_AUDIO);
  assert.deepEqual(second.packets[1].payload, audioBytes);
});

if (process.platform === 'win32') {
  test('win-audio-bridge.cs compiles cleanly with x64 csc.exe', () => {
    const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
    if (!fs.existsSync(csc)) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qac-bridge-'));
    try {
      const outExe = path.join(tmpDir, 'win-audio-bridge.exe');
      const src = path.resolve(__dirname, '../core/win-audio-bridge.cs');
      execFileSync(csc, ['/nologo', '/optimize+', '/platform:x64', `/out:${outExe}`, src], {
        windowsHide: true,
        timeout: 25000,
      });
      assert.equal(fs.existsSync(outExe), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}
