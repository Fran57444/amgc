import { createHash, randomUUID, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const updateChannel = 'stable';
const updatePlatform = 'windows-x64';
const maxArchiveSize = 1024 * 1024 * 1024;
const maxManifestSize = 64 * 1024;
const stableVersionPattern = /^\d+\.\d+\.\d+(?:-?[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*)?$/i;

export function compareStableVersions(left, right) {
    const parse = version => {
        if (typeof version !== 'string' || !stableVersionPattern.test(version)) {
            throw new Error(`Versión estable no válida: ${version}`);
        }
        const match = /^(\d+)\.(\d+)\.(\d+)(?:-?([a-z][a-z0-9]*(?:[.-][a-z0-9]+)*))?$/i.exec(version);
        return {
            parts: match.slice(1, 4).map(part => BigInt(part)),
            suffix: match[4]?.toLowerCase() || ''
        };
    };
    const leftParts = parse(left);
    const rightParts = parse(right);
    for (let index = 0; index < leftParts.parts.length; index += 1) {
        if (leftParts.parts[index] < rightParts.parts[index]) return -1;
        if (leftParts.parts[index] > rightParts.parts[index]) return 1;
    }
    if (leftParts.suffix === rightParts.suffix) return 0;
    if (!leftParts.suffix) return -1;
    if (!rightParts.suffix) return 1;
    return leftParts.suffix.localeCompare(rightParts.suffix, 'en');
}

export function getManifestSigningPayload(manifest) {
    return Buffer.from(JSON.stringify({
        version: manifest.version,
        channel: manifest.channel,
        platform: manifest.platform,
        url: manifest.url,
        sha256: manifest.sha256,
        size: manifest.size
    }));
}

export function validateUpdateManifest(manifest, {
    manifestUrl,
    publicKey,
    currentVersion
}) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('El manifiesto de actualización no tiene un formato válido.');
    }
    if (
        manifest.channel !== updateChannel
        || manifest.platform !== updatePlatform
        || typeof manifest.version !== 'string'
        || !stableVersionPattern.test(manifest.version)
        || typeof manifest.url !== 'string'
        || !/^[a-f0-9]{64}$/.test(manifest.sha256)
        || !Number.isSafeInteger(manifest.size)
        || manifest.size < 1
        || manifest.size > maxArchiveSize
        || typeof manifest.signature !== 'string'
    ) {
        throw new Error('El manifiesto no coincide con el canal o plataforma, o contiene datos no válidos.');
    }
    const manifestAddress = new URL(manifestUrl);
    const archiveAddress = new URL(manifest.url, manifestAddress);
    if (
        manifestAddress.protocol !== 'https:'
        || archiveAddress.protocol !== 'https:'
        || archiveAddress.origin !== manifestAddress.origin
        || archiveAddress.username
        || archiveAddress.password
        || archiveAddress.hash
    ) {
        throw new Error('La URL del paquete de actualización no es segura.');
    }

    const signature = Buffer.from(manifest.signature, 'base64');
    if (signature.toString('base64') !== manifest.signature) {
        throw new Error('La firma del manifiesto no está codificada correctamente.');
    }
    const signatureValid = verify(
        null,
        getManifestSigningPayload(manifest),
        publicKey,
        signature
    );
    if (!signatureValid) {
        throw new Error('La firma del manifiesto de actualización no es válida.');
    }
    if (compareStableVersions(manifest.version, currentVersion) <= 0) {
        return null;
    }

    return {
        ...manifest,
        archiveUrl: archiveAddress.href
    };
}

async function readUpdateConfiguration(app) {
    const configPath = path.join(app.getAppPath(), 'electron', 'update-config.json');
    let contents;
    try {
        contents = await readFile(configPath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error('El actualizador no está configurado con la URL pública de Cloudflare R2.');
        }
        throw error;
    }

    const config = JSON.parse(contents);
    if (typeof config.baseUrl !== 'string' || typeof config.publicKey !== 'string') {
        throw new Error('La configuración del actualizador está incompleta.');
    }
    const baseUrl = new URL(config.baseUrl);
    if (
        baseUrl.protocol !== 'https:'
        || baseUrl.username
        || baseUrl.password
        || baseUrl.search
        || baseUrl.hash
    ) {
        throw new Error('La URL pública de actualizaciones debe usar HTTPS y no incluir credenciales.');
    }
    return {
        manifestUrl: new URL('stable/windows-x64/latest.json', baseUrl).href,
        publicKey: config.publicKey
    };
}

async function fetchResponse(url, fetchImpl) {
    const controller = new AbortController();
    let timeout = setTimeout(() => controller.abort(), 30000);
    const resetInactivityTimeout = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(), 90000);
    };
    try {
        const response = await fetchImpl(url, {
            redirect: 'error',
            signal: controller.signal,
            headers: { accept: 'application/zip' }
        });
        clearTimeout(timeout);
        if (!response.ok) {
            throw new Error(`El servidor de actualizaciones respondió HTTP ${response.status}.`);
        }
        resetInactivityTimeout();
        return {
            response,
            resetInactivityTimeout,
            clearInactivityTimeout: () => clearTimeout(timeout)
        };
    } catch (error) {
        clearTimeout(timeout);
        throw error;
    }
}

async function readUpdateManifest(response) {
    if (!response.body) throw new Error('El servidor no entregó el manifiesto de actualización.');
    const chunks = [];
    let size = 0;
    for await (const chunk of Readable.fromWeb(response.body)) {
        size += chunk.length;
        if (size > maxManifestSize) {
            throw new Error('El manifiesto de actualización excede el tamaño permitido.');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function resolveInstallDirectory(app) {
    const executablePath = await realpath(app.getPath('exe'));
    if (path.basename(executablePath).toLowerCase() !== 'amgc.exe') {
        throw new Error('No se reconoce la ubicación del ejecutable de AMGC.');
    }
    const installDirectory = await realpath(path.dirname(executablePath));
    const installRoot = path.parse(installDirectory).root;
    if (installDirectory === installRoot) {
        throw new Error('La ubicación de instalación de AMGC no es segura para actualizar.');
    }
    const resourcesDirectory = path.join(installDirectory, 'resources');
    const applicationPath = path.resolve(app.getAppPath());
    const relativeApplicationPath = path.relative(resourcesDirectory, applicationPath);
    if (
        !relativeApplicationPath
        || relativeApplicationPath === '..'
        || relativeApplicationPath.startsWith(`..${path.sep}`)
        || path.isAbsolute(relativeApplicationPath)
    ) {
        throw new Error('No se encontró el paquete instalado de AMGC.');
    }
    return installDirectory;
}

async function canWriteToDirectory(directory) {
    const probePath = path.join(directory, `.amgc-update-${randomUUID()}.tmp`);
    try {
        await writeFile(probePath, '', { flag: 'wx' });
        await unlink(probePath);
        return true;
    } catch (error) {
        try {
            await unlink(probePath);
        } catch (cleanupError) {
            if (cleanupError.code !== 'ENOENT') throw cleanupError;
        }
        if (error.code === 'EACCES' || error.code === 'EPERM') return false;
        throw error;
    }
}

function spawnAndWaitForStart(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const { waitForExit, ...spawnOptions } = options;
        const child = spawn(command, args, {
            windowsHide: true,
            stdio: 'ignore',
            ...spawnOptions
        });
        child.once('error', reject);
        if (waitForExit) {
            child.once('exit', code => {
                if (code === 0) resolve(child);
                else reject(new Error('Se canceló o no se pudo iniciar la elevación de permisos.'));
            });
        } else {
            child.once('spawn', () => {
                if (options.detached) child.unref();
                resolve(child);
            });
        }
    });
}

async function spawnElevatedUpdateHelper(helperContents, helperConfig) {
    const encodedHelper = Buffer.from(helperContents).toString('base64');
    const encodedConfig = Buffer.from(JSON.stringify(helperConfig)).toString('base64');
    const elevatedCommand = [
        `$helper = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedHelper}'))`,
        `$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedConfig}'))`,
        '$scriptBlock = [ScriptBlock]::Create($helper)',
        '& $scriptBlock -ConfigJson $config'
    ].join('; ');
    const encodedElevatedCommand = Buffer.from(elevatedCommand, 'utf16le').toString('base64');
    const workingDirectory = quotePowerShellLiteral(helperConfig.userDataDirectory);
    const launcherCommand = `try { Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encodedElevatedCommand}') -WorkingDirectory ${workingDirectory} -Verb RunAs -ErrorAction Stop | Out-Null; exit 0 } catch { exit 1 }`;
    if (launcherCommand.length > 30000) {
        throw new Error('El helper de actualización excede el límite seguro de comandos de Windows.');
    }
    await spawnAndWaitForStart(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', launcherCommand],
        { waitForExit: true }
    );
}

function quotePowerShellLiteral(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
}

async function spawnDetachedUpdateHelper(helperPath, configPath) {
    const helperArguments = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        helperPath,
        '-ConfigPath',
        configPath
    ];
    const shellArguments = helperArguments.map(argument => `"${argument}"`).join(' ');
    const launcherCommand = [
        "$ErrorActionPreference = 'Stop'",
        "$shell = New-Object -ComObject Shell.Application",
        `$shell.ShellExecute(${quotePowerShellLiteral('powershell.exe')}, ${quotePowerShellLiteral(shellArguments)}, ${quotePowerShellLiteral(path.dirname(helperPath))}, 'open', 0)`
    ].join('; ');
    const encodedLauncher = Buffer.from(launcherCommand, 'utf16le').toString('base64');
    await spawnAndWaitForStart(
        'powershell.exe',
        ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', encodedLauncher],
        { waitForExit: true }
    );
}

async function waitForUpdateProgressWindow(readyPath, progressPath, logPath, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            await readFile(readyPath, 'utf8');
            return;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }

        try {
            const progressContents = (await readFile(progressPath, 'utf8')).replace(/^\uFEFF/, '');
            const progressState = JSON.parse(progressContents);
            if (progressState.status === 'error') {
                throw new Error(progressState.message || 'El helper no pudo abrir la ventana de progreso.');
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error(`El helper no confirmó que la ventana de progreso esté visible. Consulta el registro: ${logPath}`);
}

export async function prepareUpdateAttempt(progressPath, readyPath, logPath) {
    const previousLogPath = `${logPath}.previous`;
    await rm(previousLogPath, { force: true });
    try {
        await rename(logPath, previousLogPath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await Promise.all([
        rm(progressPath, { force: true }),
        rm(readyPath, { force: true })
    ]);
}

export function createDesktopUpdater({ app, setState, fetchImpl = fetch }) {
    let update = null;
    let archivePath = null;
    let installing = false;

    const report = nextState => setState({
        version: null,
        progress: 0,
        ...nextState
    });

    return {
        async checkForUpdates() {
            report({ status: 'checking' });
            update = null;
            try {
                const config = await readUpdateConfiguration(app);
                const response = await fetchImpl(config.manifestUrl, {
                    redirect: 'error',
                    signal: AbortSignal.timeout(15000),
                    headers: { accept: 'application/json' }
                });
                if (!response.ok) {
                    throw new Error(`El servidor de actualizaciones respondió HTTP ${response.status}.`);
                }
                const manifest = validateUpdateManifest(await readUpdateManifest(response), {
                    ...config,
                    currentVersion: app.getVersion()
                });
                if (!manifest) {
                    report({ status: 'not-available' });
                    return null;
                }
                update = manifest;
                report({ status: 'available', version: update.version });
                return update;
            } catch (error) {
                report({
                    status: 'error',
                    error: error.message || 'No se pudo comprobar si hay actualizaciones.'
                });
                throw error;
            }
        },

        async downloadUpdate() {
            if (!update) throw new Error('No hay una actualización disponible para descargar.');
            const { version } = update;
            report({ status: 'downloading', version, progress: 0 });
            let temporaryDirectory = null;
            let clearInactivityTimeout = () => {};
            try {
                const download = await fetchResponse(update.archiveUrl, fetchImpl);
                const { response, resetInactivityTimeout } = download;
                clearInactivityTimeout = download.clearInactivityTimeout;
                if (!response.body) throw new Error('El servidor no entregó el paquete de actualización.');
                temporaryDirectory = path.join(app.getPath('temp'), `amgc-update-${randomUUID()}`);
                await mkdir(temporaryDirectory, { recursive: false });
                const destination = path.join(temporaryDirectory, 'update.zip');
                const hash = createHash('sha256');
                let downloadedBytes = 0;
                let lastProgress = -1;
                const verifyAndReport = new Transform({
                    transform(chunk, _encoding, callback) {
                        resetInactivityTimeout();
                        downloadedBytes += chunk.length;
                        if (downloadedBytes > update.size || downloadedBytes > maxArchiveSize) {
                            callback(new Error('El paquete descargado excede el tamaño publicado.'));
                            return;
                        }
                        hash.update(chunk);
                        const progress = Math.min(99, Math.floor(downloadedBytes * 100 / update.size));
                        if (progress !== lastProgress) {
                            lastProgress = progress;
                            report({ status: 'downloading', version, progress });
                        }
                        callback(null, chunk);
                    }
                });
                await pipeline(
                    Readable.fromWeb(response.body),
                    verifyAndReport,
                    createWriteStream(destination, { flags: 'wx' })
                );
                clearInactivityTimeout();
                if (downloadedBytes !== update.size) {
                    throw new Error('El paquete descargado no coincide con el tamaño publicado.');
                }
                if (hash.digest('hex') !== update.sha256) {
                    throw new Error('La verificación SHA-256 del paquete de actualización falló.');
                }
                archivePath = destination;
                report({ status: 'downloaded', version, progress: 100 });
                return { version };
            } catch (error) {
                clearInactivityTimeout();
                if (temporaryDirectory) {
                    await rm(temporaryDirectory, {
                        recursive: true,
                        force: true
                    });
                }
                report({
                    status: 'available',
                    version,
                    error: error.message || 'No se pudo descargar la actualización.'
                });
                throw error;
            }
        },

        async installUpdate() {
            if (!archivePath || !update) {
                throw new Error('La actualización aún no está lista para instalarse.');
            }
            if (installing) throw new Error('La instalación de esta actualización ya está en curso.');
            installing = true;
            let helperStarted = false;
            try {
                const installDirectory = await resolveInstallDirectory(app);
                const helperDirectory = path.join(app.getPath('userData'), 'update-helper');
                await mkdir(helperDirectory, { recursive: true });
                const helperPath = path.join(helperDirectory, 'apply-update.ps1');
                const configPath = path.join(helperDirectory, 'pending-update.json');
                const progressPath = path.join(helperDirectory, 'progress.json');
                const progressReadyPath = path.join(helperDirectory, 'progress-window.ready');
                const logPath = path.join(app.getPath('userData'), 'update-helper.log');
                await prepareUpdateAttempt(progressPath, progressReadyPath, logPath);
                const helperContents = await readFile(
                    path.join(app.getAppPath(), 'electron', 'apply-update.ps1'),
                    'utf8'
                );
                const progressWindowContents = await readFile(
                    path.join(app.getAppPath(), 'electron', 'update-progress-window.ps1'),
                    'utf8'
                );
                const progressIconContents = await readFile(
                    path.join(app.getAppPath(), 'dist', 'chaos.ico')
                );
                const progressScriptPath = path.join(helperDirectory, 'update-progress-window.ps1');
                const progressIconPath = path.join(helperDirectory, 'chaos.ico');
                await rm(progressReadyPath, { force: true });
                await writeFile(progressScriptPath, `\uFEFF${progressWindowContents.replace(/^\uFEFF/, '')}`, { mode: 0o600 });
                await writeFile(progressIconPath, progressIconContents, { mode: 0o600 });
                const helperConfig = {
                    installDirectory,
                    archivePath,
                    version: update.version,
                    sha256: update.sha256,
                    processId: process.pid,
                    userDataDirectory: app.getPath('userData')
                };

                const elevated = !(await canWriteToDirectory(path.dirname(installDirectory)));
                if (elevated) {
                    await spawnElevatedUpdateHelper(helperContents, helperConfig);
                } else {
                    await writeFile(helperPath, `\uFEFF${helperContents.replace(/^\uFEFF/, '')}`, { mode: 0o600 });
                    await writeFile(configPath, JSON.stringify(helperConfig), { mode: 0o600 });
                    await spawnDetachedUpdateHelper(helperPath, configPath);
                }
                await waitForUpdateProgressWindow(progressReadyPath, progressPath, logPath);
                helperStarted = true;
                report({ status: 'installing', version: update.version });
                archivePath = null;
            } finally {
                if (!helperStarted) {
                    installing = false;
                    archivePath = null;
                }
            }
        }
    };
}
