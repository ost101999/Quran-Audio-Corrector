const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function unpackAsarPath(p) {
    return String(p || '').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
}

function findPythonExecutable() {
    if (process.platform === 'win32') {
        const candidates = [
            'C:\\Python314\\python.exe',
            'C:\\Python313\\python.exe',
            'C:\\Python312\\python.exe',
            'C:\\Python311\\python.exe',
            'python',
        ];
        for (const c of candidates) {
            if (c === 'python' || fs.existsSync(c)) return c;
        }
        return 'python';
    }
    const macCandidates = [
        '/opt/homebrew/bin/python3',
        '/usr/local/bin/python3',
        '/usr/bin/python3',
        'python3',
    ];
    for (const c of macCandidates) {
        if (c === 'python3' || fs.existsSync(c)) return c;
    }
    return 'python3';
}

function createQuranAsrBridge({ baseDir, onStatus, onTranscript, onError }) {
    let child = null;
    let active = false;
    let ready = false;
    let buffer = '';
    let seqCounter = 0;
    let inFlight = false;
    let inFlightSince = 0;
    let consecutiveTimeouts = 0;
    let restartTimer = null;
    let lastStatus = { state: 'stopped', device: '', loadMs: 0 };

    const emitStatus = (patch) => {
        lastStatus = { ...lastStatus, ...patch };
        if (onStatus) onStatus(lastStatus);
    };

    const scheduleAutoRestart = () => {
        if (!active || restartTimer) return;
        restartTimer = setTimeout(() => {
            restartTimer = null;
            if (active && (!child || child.killed)) {
                start();
            }
        }, 800);
    };

    const start = () => {
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (child && !child.killed) {
            active = true;
            return { ok: true, status: lastStatus };
        }
        const scriptPath = unpackAsarPath(path.join(baseDir, 'core', 'quran-asr-worker.py'));
        if (!fs.existsSync(scriptPath)) {
            const msg = 'ملف محرك التفريغ القرآني غير موجود';
            emitStatus({ state: 'error', error: msg });
            return { ok: false, error: msg };
        }

        const pythonBin = findPythonExecutable();
        active = true;
        ready = false;
        inFlight = false;
        inFlightSince = 0;
        consecutiveTimeouts = 0;
        buffer = '';
        emitStatus({ state: 'starting', device: '', error: '' });

        const proc = spawn(pythonBin, ['-u', scriptPath], {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', TOKENIZERS_PARALLELISM: 'false' },
        });
        child = proc;

        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => {
            buffer += chunk;
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const raw of lines) {
                const trimmed = raw.trim();
                if (!trimmed) continue;
                try {
                    const msg = JSON.parse(trimmed);
                    if (msg.type === 'status') {
                        if (msg.state === 'ready') ready = true;
                        emitStatus({
                            state: msg.state || 'ready',
                            device: msg.device || '',
                            loadMs: Number(msg.loadMs) || 0,
                            error: '',
                        });
                    } else if (msg.type === 'transcript') {
                        inFlight = false;
                        inFlightSince = 0;
                        consecutiveTimeouts = 0;
                        if (onTranscript) onTranscript(msg);
                    } else if (msg.type === 'error') {
                        inFlight = false;
                        inFlightSince = 0;
                        consecutiveTimeouts = 0;
                        if (msg.fatal) {
                            emitStatus({ state: 'error', error: msg.message || 'تعذر تشغيل محرك التلاوة' });
                        }
                        if (onError) onError(msg);
                    }
                } catch { /* ignore non-JSON output */ }
            }
        });

        proc.stderr.setEncoding('utf8');
        proc.stderr.on('data', () => {
            // Suppress noisy library warnings on stderr
        });

        proc.on('exit', () => {
            const wasActive = active;
            if (child === proc) child = null;
            ready = false;
            inFlight = false;
            inFlightSince = 0;
            if (wasActive) {
                emitStatus({ state: 'starting' });
                scheduleAutoRestart();
            } else {
                emitStatus({ state: 'stopped', error: '' });
            }
        });

        return { ok: true, status: lastStatus };
    };

    const stop = () => {
        active = false;
        ready = false;
        inFlight = false;
        inFlightSince = 0;
        consecutiveTimeouts = 0;
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (child && !child.killed) {
            const ref = child;
            try {
                ref.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
            } catch { /* ignore */ }
            setTimeout(() => {
                try { if (!ref.killed) ref.kill(); } catch { /* ignore */ }
            }, 350);
        }
        child = null;
        emitStatus({ state: 'stopped', error: '' });
    };

    const submitAudioWindow = ({ pcm16Bytes, sampleRate = 24000, prompt = '' }) => {
        if (!active || !ready || !child || child.killed || !child.stdin) return false;
        if (inFlight && Date.now() - inFlightSince <= 6000) return false;
        if (!pcm16Bytes || pcm16Bytes.length < 320) return false;

        inFlight = true;
        inFlightSince = Date.now();
        const seq = ++seqCounter;
        const buf = Buffer.isBuffer(pcm16Bytes) ? pcm16Bytes : Buffer.from(pcm16Bytes);
        const payload = {
            cmd: 'audio',
            seq,
            sampleRate,
            pcm16_b64: buf.toString('base64'),
            prompt: String(prompt || ''),
        };
        try {
            child.stdin.write(JSON.stringify(payload) + '\n');
            return seq;
        } catch {
            inFlight = false;
            inFlightSince = 0;
            return false;
        }
    };

    const isBusyNow = () => {
        if (inFlight && inFlightSince > 0 && Date.now() - inFlightSince > 5000) {
            inFlight = false;
            inFlightSince = 0;
            consecutiveTimeouts++;
            if (consecutiveTimeouts >= 2 && active && child && !child.killed) {
                consecutiveTimeouts = 0;
                const hung = child;
                child = null;
                ready = false;
                try { hung.kill(); } catch { /* ignore */ }
                scheduleAutoRestart();
            }
        }
        return inFlight;
    };

    return {
        start,
        stop,
        submitAudioWindow,
        isReady: () => active && ready,
        isBusy: isBusyNow,
        getStatus: () => ({ ...lastStatus }),
    };
}

module.exports = {
    createQuranAsrBridge,
    findPythonExecutable,
};
