import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getManifestSigningPayload } from '../electron/desktop-updater.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = path.join(repositoryRoot, 'dist-electron');
const uploadDirectory = path.join(outputDirectory, 'r2-upload');
const packageJson = JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'));
const version = packageJson.version;
const archiveVersion = version.replace(/^(\d+\.\d+\.\d+)([a-z][a-z0-9]*(?:[.-][a-z0-9]+)*)$/i, '$1-$2');
const privateKeyValue = process.env.AMGC_UPDATE_PRIVATE_KEY;
const configuredPublicKey = process.env.AMGC_UPDATE_PUBLIC_KEY;

if (!privateKeyValue || !configuredPublicKey) {
    throw new Error('Configura AMGC_UPDATE_PRIVATE_KEY y AMGC_UPDATE_PUBLIC_KEY para firmar el manifiesto.');
}
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`La etiqueta ${process.env.GITHUB_REF_NAME} debe coincidir con v${version}.`);
}

const privateKey = createPrivateKey(privateKeyValue);
const derivedPublicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const configuredPublicKeyBytes = createPublicKey(configuredPublicKey)
    .export({ type: 'spki', format: 'der' });
if (
    privateKey.asymmetricKeyType !== 'ed25519'
    || !derivedPublicKey.equals(configuredPublicKeyBytes)
) {
    throw new Error('La clave privada de firma no coincide con la clave pública incluida en AMGC.');
}

const zipFiles = (await readdir(outputDirectory))
    .filter(filename => filename === `AMGC-Setup-${archiveVersion}.zip`);
if (zipFiles.length !== 1) {
    throw new Error(`Se esperaba un único ZIP de AMGC para la versión ${version}; se encontraron ${zipFiles.length}.`);
}

const archiveName = zipFiles[0];
const archivePath = path.join(outputDirectory, archiveName);
const hash = createHash('sha256');
let size = 0;
for await (const chunk of createReadStream(archivePath)) {
    size += chunk.length;
    hash.update(chunk);
}
if (!Number.isSafeInteger(size) || size < 1 || size > 1024 * 1024 * 1024) {
    throw new Error('El paquete ZIP tiene un tamaño no permitido para la actualización.');
}
const sha256 = hash.digest('hex');

const manifest = {
    channel: 'stable',
    platform: 'windows-x64',
    version,
    url: `${version}/${sha256}/${archiveName}`,
    sha256,
    size
};
manifest.signature = sign(null, getManifestSigningPayload(manifest), privateKey).toString('base64');

const manifestDirectory = path.join(uploadDirectory, 'stable', 'windows-x64');
const manifestPath = path.join(manifestDirectory, 'latest.json');
await mkdir(manifestDirectory, { recursive: true });
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(path.join(uploadDirectory, 'upload.json'), `${JSON.stringify({
    archivePath,
    archiveObjectKey: `stable/windows-x64/${version}/${sha256}/${archiveName}`,
    manifestPath,
    manifestObjectKey: 'stable/windows-x64/latest.json'
}, null, 2)}\n`);
console.log(`Manifiesto firmado creado para AMGC ${version}.`);
