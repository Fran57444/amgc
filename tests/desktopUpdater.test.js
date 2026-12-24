import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    compareStableVersions,
    createDesktopUpdater,
    getManifestSigningPayload,
    prepareUpdateAttempt,
    resolveInstallDirectory,
    validateUpdateManifest
} from '../electron/desktop-updater.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');

function createManifest(overrides = {}) {
    const manifest = {
        channel: 'stable',
        platform: 'windows-x64',
        version: '3.1.5',
        url: '3.1.5/AMGC-Setup-3.1.5.zip',
        sha256: 'a'.repeat(64),
        size: 128,
        ...overrides
    };
    manifest.signature = sign(null, getManifestSigningPayload(manifest), privateKey).toString('base64');
    return manifest;
}

test('compares stable versions numerically and orders letter suffixes after their base', () => {
    assert.equal(compareStableVersions('3.10.0', '3.9.9'), 1);
    assert.equal(compareStableVersions('3.1.4', '3.1.4'), 0);
    assert.equal(compareStableVersions('3.1.3', '3.1.4'), -1);
    assert.equal(compareStableVersions('3.1.8a', '3.1.8'), 1);
    assert.equal(compareStableVersions('3.1.8-a', '3.1.8a'), 0);
    assert.equal(compareStableVersions('3.1.9', '3.1.8a'), 1);
    assert.throws(() => compareStableVersions('3.1.x', '3.1.4'));
});

test('clears stale updater progress and preserves the previous attempt log', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'amgc-update-attempt-'));
    const progressPath = path.join(directory, 'progress.json');
    const readyPath = path.join(directory, 'progress-window.ready');
    const logPath = path.join(directory, 'update-helper.log');
    await Promise.all([
        writeFile(progressPath, JSON.stringify({ status: 'error', message: 'Old failure' })),
        writeFile(readyPath, 'old attempt'),
        writeFile(logPath, 'Old failure')
    ]);

    try {
        await prepareUpdateAttempt(progressPath, readyPath, logPath);
        await assert.rejects(readFile(progressPath), { code: 'ENOENT' });
        await assert.rejects(readFile(readyPath), { code: 'ENOENT' });
        assert.equal(await readFile(`${logPath}.previous`, 'utf8'), 'Old failure');
        await assert.rejects(readFile(logPath), { code: 'ENOENT' });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('accepts a signed newer package on the configured HTTPS origin', () => {
    const manifest = createManifest();
    const result = validateUpdateManifest(manifest, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.4'
    });
    assert.equal(result.archiveUrl, 'https://updates.example.com/stable/windows-x64/3.1.5/AMGC-Setup-3.1.5.zip');
});

test('rejects modified signatures and cross-origin package URLs', () => {
    const modified = createManifest();
    modified.sha256 = 'b'.repeat(64);
    assert.throws(() => validateUpdateManifest(modified, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.4'
    }), /firma/i);

    const externalUrl = createManifest({ url: 'https://attacker.example/payload.zip' });
    assert.throws(() => validateUpdateManifest(externalUrl, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.4'
    }), /URL.*segura/i);
});

test('does not offer an equal or older version', () => {
    const manifest = createManifest({ version: '3.1.4' });
    assert.equal(validateUpdateManifest(manifest, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.4'
    }), null);
});

test('accepts the 3.1.8a release version and compares it with Electron normalized version', () => {
    const manifest = createManifest({
        version: '3.1.8a',
        url: '3.1.8a/AMGC-Setup-3.1.8-a.zip'
    });
    const result = validateUpdateManifest(manifest, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.8'
    });
    assert.equal(result.version, '3.1.8a');
    assert.equal(result.archiveUrl, 'https://updates.example.com/stable/windows-x64/3.1.8a/AMGC-Setup-3.1.8-a.zip');
    assert.equal(validateUpdateManifest(manifest, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.8-a'
    }), null);
});

test('offers 3.1.8b as an update over the installed 3.1.8a version', () => {
    const manifest = createManifest({
        version: '3.1.8b',
        url: '3.1.8b/AMGC-Setup-3.1.8-b.zip'
    });
    const result = validateUpdateManifest(manifest, {
        manifestUrl: 'https://updates.example.com/stable/windows-x64/latest.json',
        publicKey,
        currentVersion: '3.1.8-a'
    });

    assert.equal(result.version, '3.1.8b');
    assert.equal(compareStableVersions('3.1.8b', '3.1.8a'), 1);
});

test('orders 3.1.8c after the 3.1.8b updater fix', () => {
    assert.equal(compareStableVersions('3.1.8c', '3.1.8b'), 1);
});

test('orders 3.1.8d after 3.1.8c for the update UI test release', () => {
    assert.equal(compareStableVersions('3.1.8d', '3.1.8c'), 1);
});

test('orders 3.1.8e after 3.1.8d for the helper handoff fix', () => {
    assert.equal(compareStableVersions('3.1.8e', '3.1.8d'), 1);
});

test('orders 3.1.8f after 3.1.8e for the next updater test release', () => {
    assert.equal(compareStableVersions('3.1.8f', '3.1.8e'), 1);
});

test('orders 3.1.8g after 3.1.8f for the install-directory lock fix', () => {
    assert.equal(compareStableVersions('3.1.8g', '3.1.8f'), 1);
});

test('orders 3.1.8h after 3.1.8g for the persistent desktop session fix', () => {
    assert.equal(compareStableVersions('3.1.8h', '3.1.8g'), 1);
});

test('orders 3.1.8i after 3.1.8h for the persistent desktop session release', () => {
    assert.equal(compareStableVersions('3.1.8i', '3.1.8h'), 1);
});

test('orders 3.1.8j after 3.1.8i for the next updater test release', () => {
    assert.equal(compareStableVersions('3.1.8j', '3.1.8i'), 1);
});

test('orders 3.1.8k after 3.1.8j for the updater working-directory fix', () => {
    assert.equal(compareStableVersions('3.1.8k', '3.1.8j'), 1);
});

test('orders 3.1.8l after 3.1.8k for the saved-session test release', () => {
    assert.equal(compareStableVersions('3.1.8l', '3.1.8k'), 1);
});

test('orders 3.1.8m after 3.1.8l for the clean update handoff fix', () => {
    assert.equal(compareStableVersions('3.1.8m', '3.1.8l'), 1);
});

test('accepts installed Electron apps with an unpacked resources/app directory', async () => {
    const installDirectory = await mkdtemp(path.join(tmpdir(), 'amgc-install-layout-'));
    const resourcesDirectory = path.join(installDirectory, 'resources');
    const applicationPath = path.join(resourcesDirectory, 'app');
    await mkdir(applicationPath, { recursive: true });
    const executablePath = path.join(installDirectory, 'AMGC.exe');
    await writeFile(executablePath, '');

    try {
        assert.equal(await resolveInstallDirectory({
            getPath: () => executablePath,
            getAppPath: () => applicationPath
        }), installDirectory);
    } finally {
        await rm(installDirectory, { recursive: true, force: true });
    }
});

test('accepts an ASAR app path without statting Electron virtualizes the archive', async () => {
    const installDirectory = await mkdtemp(path.join(tmpdir(), 'amgc-install-asar-'));
    const resourcesDirectory = path.join(installDirectory, 'resources');
    const applicationPath = path.join(resourcesDirectory, 'app.asar');
    const executablePath = path.join(installDirectory, 'AMGC.exe');
    await mkdir(resourcesDirectory, { recursive: true });
    await writeFile(applicationPath, 'asar');
    await writeFile(executablePath, '');

    try {
        assert.equal(await resolveInstallDirectory({
            getPath: () => executablePath,
            getAppPath: () => applicationPath
        }), installDirectory);
    } finally {
        await rm(installDirectory, { recursive: true, force: true });
    }
});

test('rejects an Electron app path outside the executable install resources', async () => {
    const installDirectory = await mkdtemp(path.join(tmpdir(), 'amgc-install-outside-'));
    const executablePath = path.join(installDirectory, 'AMGC.exe');
    await writeFile(executablePath, '');

    try {
        await assert.rejects(resolveInstallDirectory({
            getPath: () => executablePath,
            getAppPath: () => path.join(installDirectory, '..', 'other-app', 'resources', 'app.asar')
        }), /paquete instalado/i);
    } finally {
        await rm(installDirectory, { recursive: true, force: true });
    }
});

test('reports missing R2 configuration instead of silently disabling updates', async () => {
    const appPath = await mkdtemp(path.join(tmpdir(), 'amgc-update-test-'));
    const states = [];
    try {
        const updater = createDesktopUpdater({
            app: {
                getAppPath: () => appPath,
                getVersion: () => '3.1.4'
            },
            setState: state => states.push(state)
        });
        await assert.rejects(updater.checkForUpdates(), /no está configurado/i);
        assert.equal(states.at(-1).status, 'error');
    } finally {
        await rm(appPath, { recursive: true, force: true });
    }
});

test('downloads only a package matching the signed size and SHA-256', async () => {
    const appPath = await mkdtemp(path.join(tmpdir(), 'amgc-update-download-'));
    const configDirectory = path.join(appPath, 'electron');
    const packageBytes = Buffer.from('signed package bytes');
    const manifest = createManifest({
        size: packageBytes.length,
        sha256: createHash('sha256').update(packageBytes).digest('hex')
    });
    const states = [];
    await mkdir(configDirectory);
    await writeFile(path.join(configDirectory, 'update-config.json'), JSON.stringify({
        baseUrl: 'https://updates.example.com/',
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString()
    }));

    try {
        const updater = createDesktopUpdater({
            app: {
                getAppPath: () => appPath,
                getPath: () => appPath,
                getVersion: () => '3.1.4'
            },
            setState: state => states.push(state),
            fetchImpl: async url => url.endsWith('latest.json')
                ? new Response(JSON.stringify(manifest), { status: 200 })
                : new Response(packageBytes, { status: 200 })
        });

        await updater.checkForUpdates();
        await updater.downloadUpdate();
        assert.equal(states.at(-1).status, 'downloaded');
    } finally {
        await rm(appPath, { recursive: true, force: true });
    }
});

test('rejects and removes a downloaded package with a mismatched digest', async () => {
    const appPath = await mkdtemp(path.join(tmpdir(), 'amgc-update-integrity-'));
    const configDirectory = path.join(appPath, 'electron');
    const expectedBytes = Buffer.from('expected package');
    const manifest = createManifest({
        size: expectedBytes.length,
        sha256: createHash('sha256').update(expectedBytes).digest('hex')
    });
    const states = [];
    await mkdir(configDirectory);
    await writeFile(path.join(configDirectory, 'update-config.json'), JSON.stringify({
        baseUrl: 'https://updates.example.com/',
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString()
    }));

    try {
        const updater = createDesktopUpdater({
            app: {
                getAppPath: () => appPath,
                getPath: () => appPath,
                getVersion: () => '3.1.4'
            },
            setState: state => states.push(state),
            fetchImpl: async url => url.endsWith('latest.json')
                ? new Response(JSON.stringify(manifest), { status: 200 })
                : new Response(Buffer.from('tampered package'), { status: 200 })
        });

        await updater.checkForUpdates();
        await assert.rejects(updater.downloadUpdate(), /SHA-256/i);
        assert.equal(states.at(-1).status, 'available');
        assert.deepEqual(await readdir(appPath), ['electron']);
    } finally {
        await rm(appPath, { recursive: true, force: true });
    }
});
