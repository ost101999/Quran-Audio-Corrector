const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const electronPath = require('electron');

const DEV_PORT = 5188;
const DEV_URL = `http://localhost:${DEV_PORT}`;
const isDevMode = process.argv.includes('--dev');
const distIndex = path.join(__dirname, 'dist', 'index.html');

if (!isDevMode && fs.existsSync(distIndex)) {
    const electronEnv = { ...process.env };
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    delete electronEnv.VITE_DEV_SERVER_URL;
    const child = spawn(electronPath, ['.'], {
        cwd: __dirname,
        env: electronEnv,
        detached: true,
        stdio: 'ignore',
    });
    child.unref();
    process.exit(0);
}

const viteBin = path.join(__dirname, 'node_modules', 'vite', 'bin', 'vite.js');
const viteProc = spawn(
    process.execPath,
    [viteBin, '--port', String(DEV_PORT), '--strictPort'],
    { cwd: __dirname, stdio: ['ignore', 'inherit', 'inherit'] }
);

function waitForVite(retries = 60) {
    return new Promise((resolve, reject) => {
        const tryConnect = (left) => {
            const req = http.get(DEV_URL, (res) => {
                res.resume();
                resolve();
            });
            req.on('error', () => {
                if (left <= 0) reject(new Error('Vite dev server did not start'));
                else setTimeout(() => tryConnect(left - 1), 250);
            });
        };
        tryConnect(retries);
    });
}

let electronProc = null;
let isReloading = false;
let isShuttingDown = false;

function shutdownAll(code = 0) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    try {
        if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(false);
        }
    } catch { /* ignore */ }
    try { if (electronProc && !electronProc.killed) electronProc.kill(); } catch { /* ignore */ }
    try { if (viteProc && !viteProc.killed) viteProc.kill(); } catch { /* ignore */ }
    process.exit(code);
}

function launchElectron() {
    const electronEnv = { ...process.env, VITE_DEV_SERVER_URL: DEV_URL };
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronPath, ['.'], {
        cwd: __dirname,
        env: electronEnv,
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    electronProc = child;
    child.on('exit', () => {
        if (isShuttingDown) return;
        if (isReloading) {
            isReloading = false;
            setTimeout(() => {
                if (!isShuttingDown) launchElectron();
            }, 250);
            return;
        }
        shutdownAll(0);
    });
}

function reloadElectron() {
    if (isShuttingDown || isReloading) return;
    isReloading = true;
    console.log('\n[Dev Mode] Reloading Electron...');
    const target = electronProc;
    if (!target || target.killed || target.exitCode !== null) {
        isReloading = false;
        launchElectron();
        return;
    }
    try { target.kill(); } catch { /* ignore */ }
    setTimeout(() => {
        if (isReloading && target && target.exitCode === null) {
            try { target.kill('SIGKILL'); } catch { /* ignore */ }
        }
    }, 1500);
}

waitForVite().then(() => {
    console.log('\n[Dev Mode] Press [R] to reload Electron | [Ctrl+C] to quit\n');
    launchElectron();

    if (process.stdin.isTTY) {
        try {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', (key) => {
                if (key === '\u0003') {
                    shutdownAll(0);
                } else if (key === 'r' || key === 'R') {
                    reloadElectron();
                }
            });
        } catch { /* ignore */ }
    }
}).catch((err) => {
    console.error(err);
    shutdownAll(1);
});

process.on('SIGINT', () => shutdownAll(0));
process.on('SIGTERM', () => shutdownAll(0));
