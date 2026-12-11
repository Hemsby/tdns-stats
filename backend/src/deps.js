'use strict';

// Keeps node_modules in step with package.json for git based installs.
//
// The systemd updater only pulls the new code and restarts, so a release that
// changes dependencies would otherwise keep running on the old packages. This
// runs before any third party module is loaded, so it may only use built-ins.

const fs           = require('fs');
const path         = require('path');
const crypto       = require('crypto');
const { spawnSync } = require('child_process');

const BACKEND_DIR    = path.join(__dirname, '..');
const PACKAGE_PATH   = path.join(BACKEND_DIR, 'package.json');
const MODULES_DIR    = path.join(BACKEND_DIR, 'node_modules');
const STAMP_PATH     = path.join(MODULES_DIR, '.tdns-stats-deps');
const INSTALL_TIMEOUT_MS = 120000;

function isDocker() {
    // The image build installs dependencies, and the container is rebuilt on every update.
    return process.env.DEPLOYMENT_TYPE === 'docker' || fs.existsSync('/.dockerenv');
}

function requiredNodeMajor(pkg) {
    const match = /(\d+)/.exec(pkg.engines?.node || '');
    return match ? parseInt(match[1], 10) : 0;
}

// Includes the version so every release refreshes the packages once, even when only an
// indirect dependency has a fix. Docker images get the same on every rebuild.
function depsHash(pkg) {
    return crypto.createHash('sha256')
        .update(JSON.stringify({ version: pkg.version, dependencies: pkg.dependencies || {} }))
        .digest('hex');
}

function findNpm() {
    const binDir = path.dirname(process.execPath);
    const candidates = [
        path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        '/usr/lib/node_modules/npm/bin/npm-cli.js',
        '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
        '/usr/share/nodejs/npm/bin/npm-cli.js',
    ];
    const cli = candidates.find(p => fs.existsSync(p));
    return cli
        ? { cmd: process.execPath, args: [cli] }
        : { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: [] };
}

function readStamp() {
    try {
        return fs.readFileSync(STAMP_PATH, 'utf8').trim();
    } catch {
        return null;
    }
}

function ensureDeps() {
    if (isDocker()) return;

    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'));
    } catch (e) {
        console.warn('[deps] could not read package.json, skipping dependency check:', e.message);
        return;
    }

    const wanted = depsHash(pkg);
    if (readStamp() === wanted) return;

    const needMajor = requiredNodeMajor(pkg);
    const haveMajor = parseInt(process.versions.node.split('.')[0], 10);
    if (needMajor && haveMajor < needMajor) {
        console.warn(`[deps] Node.js ${process.versions.node} is older than the required ${pkg.engines.node}; ` +
            'not updating dependencies. Upgrade Node.js, then restart tdns-stats.');
        return;
    }

    // npm update rather than npm install: install keeps any already installed indirect
    // dependency that still fits its range, so a fix in one would never arrive. Update moves
    // everything to the newest allowed version, like a fresh Docker build, and also installs
    // missing packages and removes dropped ones. It does not change package.json.
    const npm = findNpm();
    console.log('[deps] new version or dependencies, running npm update');
    const result = spawnSync(npm.cmd, [
        ...npm.args,
        'update', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts',
        '--fetch-retries=1', '--fetch-timeout=20000',
    ], {
        cwd: BACKEND_DIR,
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}` },
        encoding: 'utf8',
        timeout: INSTALL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
    });

    if (result.error || result.status !== 0) {
        const reason = result.error
            ? result.error.message
            : (result.stderr || result.stdout || `exit code ${result.status}`).trim().split('\n').slice(-3).join(' ');
        console.warn('[deps] npm update failed, continuing with the installed packages; will retry on next start:', reason);
        return;
    }

    try {
        fs.writeFileSync(STAMP_PATH, wanted + '\n');
    } catch (e) {
        console.warn('[deps] installed, but could not write the stamp file:', e.message);
    }
    console.log('[deps] dependencies up to date');
}

module.exports = { ensureDeps, requiredNodeMajor };
