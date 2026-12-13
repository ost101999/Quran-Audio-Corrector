const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const PKT_AUDIO = 0x01;
const PKT_STATUS = 0x02;
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const SWIFTC_PATH = '/usr/bin/swiftc';

function unpackAsarPath(p) {
    return String(p || '').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
}

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function execFileAsync(cmd, args, opts = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function consumePacketFrames(accumulator, chunk) {
    const buf = accumulator && accumulator.length > 0
        ? Buffer.concat([accumulator, chunk])
        : chunk;
    const packets = [];
    let offset = 0;

    while (offset + 5 <= buf.length) {
        const type = buf[offset];
        const length = buf.readUInt32LE(offset + 1);
        if (length > 1024 * 1024) {
            offset += 1;
            continue;
        }
        if (offset + 5 + length > buf.length) break;
        const payload = buf.subarray(offset + 5, offset + 5 + length);
        packets.push({ type, payload });
        offset += 5 + length;
    }

    const remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
    return { packets, remainder };
}

function createStudentAudioBridge({ userDataDir, baseDir, onAudioChunk, onStatus }) {
    let child = null;
    let stopped = true;
    let starting = false;
    let restartTimer = null;
    let frameAccumulator = Buffer.alloc(0);
    let pcmBatch = [];
    let pcmBatchBytes = 0;
    let status = {
        mode: 'starting',
        state: 'idle',
        pid: 0,
        vmAvailable: false,
    };

    const updateStatus = (patch) => {
        status = { ...status, ...patch };
        if (onStatus) onStatus(status);
    };

    const flushPcmBatch = () => {
        if (pcmBatchBytes === 0) return;
        const merged = Buffer.concat(pcmBatch, pcmBatchBytes);
        pcmBatch = [];
        pcmBatchBytes = 0;
        if (onAudioChunk) {
            onAudioChunk(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
        }
    };

    const ensureNativeBinary = async () => {
        fs.mkdirSync(userDataDir, { recursive: true });

        if (process.platform === 'win32') {
            if (!fs.existsSync(CSC_PATH)) return { ok: false, reason: 'NO_CSC' };
            const srcPath = unpackAsarPath(path.join(baseDir, 'core', 'win-audio-bridge.cs'));
            if (!fs.existsSync(srcPath)) return { ok: false, reason: 'NO_SOURCE' };

            const outExe = path.join(userDataDir, 'win-audio-bridge.exe');
            const hashPath = path.join(userDataDir, 'win-audio-bridge.sha256');
            const currentHash = sha256File(srcPath);
            const savedHash = fs.existsSync(hashPath) ? fs.readFileSync(hashPath, 'utf8').trim() : '';

            if (!fs.existsSync(outExe) || savedHash !== currentHash) {
                const { err, stderr } = await execFileAsync(CSC_PATH, [
                    '/nologo',
                    '/optimize+',
                    '/platform:x64',
                    `/out:${outExe}`,
                    srcPath,
                ], { timeout: 25000 });
                if (err || !fs.existsSync(outExe)) {
                    return { ok: false, reason: stderr || err?.message || 'COMPILE_FAILED' };
                }
                fs.writeFileSync(hashPath, currentHash, 'utf8');
            }
            return { ok: true, binPath: outExe };
        }

        if (process.platform === 'darwin') {
            if (!fs.existsSync(SWIFTC_PATH)) return { ok: false, reason: 'NO_SWIFTC' };
            const srcPath = unpackAsarPath(path.join(baseDir, 'core', 'mac-zoom-bridge.swift'));
            if (!fs.existsSync(srcPath)) return { ok: false, reason: 'NO_SOURCE' };

            const outBin = path.join(userDataDir, 'mac-zoom-bridge');
            const hashPath = path.join(userDataDir, 'mac-zoom-bridge.sha256');
            const currentHash = sha256File(srcPath);
            const savedHash = fs.existsSync(hashPath) ? fs.readFileSync(hashPath, 'utf8').trim() : '';

            if (!fs.existsSync(outBin) || savedHash !== currentHash) {
                const { err, stderr } = await execFileAsync(SWIFTC_PATH, [
                    '-O',
                    srcPath,
                    '-o',
                    outBin,
                ], { timeout: 45000 });
                if (err || !fs.existsSync(outBin)) {
                    return { ok: false, reason: stderr || err?.message || 'SWIFT_COMPILE_FAILED' };
                }
                fs.writeFileSync(hashPath, currentHash, 'utf8');
            }
            return { ok: true, binPath: outBin };
        }

        return { ok: false, reason: 'UNSUPPORTED_PLATFORM' };
    };

    const spawnHelper = async () => {
        if (stopped || starting || (child && !child.killed)) return;
        starting = true;
        try {
            const built = await ensureNativeBinary();
            if (stopped) return;
            if (!built.ok) {
                updateStatus({ mode: 'fallback-loopback', state: built.reason || 'fallback', pid: 0 });
                return;
            }

            frameAccumulator = Buffer.alloc(0);
            pcmBatch = [];
            pcmBatchBytes = 0;

            const proc = spawn(built.binPath, [], {
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'ignore'],
            });
            child = proc;

            proc.stdout.on('data', (chunk) => {
                const res = consumePacketFrames(frameAccumulator, chunk);
                frameAccumulator = res.remainder;

                for (const pkt of res.packets) {
                    if (pkt.type === PKT_AUDIO) {
                        pcmBatch.push(Buffer.from(pkt.payload));
                        pcmBatchBytes += pkt.payload.length;
                        if (pcmBatchBytes >= 2880) {
                            flushPcmBatch();
                        }
                    } else if (pkt.type === PKT_STATUS) {
                        try {
                            const parsed = JSON.parse(pkt.payload.toString('utf8'));
                            const stateStr = String(parsed.state || 'ready');
                            const mode = stateStr === 'permission-needed' || stateStr === 'unsupported-macos'
                                ? 'fallback-loopback'
                                : 'zoom-native';
                            updateStatus({
                                mode,
                                state: stateStr,
                                pid: Number(parsed.pid) || 0,
                                vmAvailable: Boolean(parsed.vmAvailable),
                            });
                        } catch { /* ignore malformed status */ }
                    }
                }
            });

            proc.on('exit', () => {
                if (child === proc) child = null;
                flushPcmBatch();
                if (!stopped) {
                    updateStatus({ mode: 'fallback-loopback', state: 'restarting', pid: 0 });
                    if (restartTimer) clearTimeout(restartTimer);
                    restartTimer = setTimeout(() => {
                        if (!stopped) void spawnHelper();
                    }, 3000);
                }
            });
        } finally {
            starting = false;
        }
    };

    const start = async () => {
        stopped = false;
        await spawnHelper();
    };

    const stop = () => {
        stopped = true;
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (child && !child.killed) {
            try {
                child.stdin.write('VM_REPLAY_OFF\nQUIT\n');
            } catch { /* ignore */ }
            const ref = child;
            setTimeout(() => {
                try { if (!ref.killed) ref.kill(); } catch { /* ignore */ }
            }, 250);
        }
        child = null;
    };

    const setReplayRouting = (active, isolateLocalMonitoring = true) => {
        if (!child || child.killed || !child.stdin) return false;
        try {
            if (active) {
                child.stdin.write(isolateLocalMonitoring ? 'VM_REPLAY_ON 1\n' : 'VM_REPLAY_ON 0\n');
            } else {
                child.stdin.write('VM_REPLAY_OFF\n');
            }
            return true;
        } catch {
            return false;
        }
    };

    return {
        start,
        stop,
        setReplayRouting,
        getStatus: () => ({ ...status }),
    };
}

module.exports = {
    PKT_AUDIO,
    PKT_STATUS,
    consumePacketFrames,
    createStudentAudioBridge,
};
