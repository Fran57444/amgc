import { createPublicKey } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseUrlValue = process.env.AMGC_UPDATE_BASE_URL;
const publicKey = process.env.AMGC_UPDATE_PUBLIC_KEY;

if (!baseUrlValue || !publicKey) {
    throw new Error('Configura AMGC_UPDATE_BASE_URL y AMGC_UPDATE_PUBLIC_KEY antes de empaquetar.');
}

const baseUrl = new URL(baseUrlValue);
if (
    baseUrl.protocol !== 'https:'
    || baseUrl.username
    || baseUrl.password
    || baseUrl.search
    || baseUrl.hash
) {
    throw new Error('AMGC_UPDATE_BASE_URL debe ser una URL HTTPS pública sin credenciales.');
}
if (createPublicKey(publicKey).asymmetricKeyType !== 'ed25519') {
    throw new Error('AMGC_UPDATE_PUBLIC_KEY debe ser una clave pública Ed25519.');
}

const configPath = path.join(repositoryRoot, 'electron', 'update-config.json');
await writeFile(configPath, `${JSON.stringify({
    baseUrl: baseUrl.href.endsWith('/') ? baseUrl.href : `${baseUrl.href}/`,
    publicKey
}, null, 2)}\n`, { mode: 0o600 });
