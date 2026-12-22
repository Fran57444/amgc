import { generateKeyPairSync } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const privateKeyPath = path.join(homedir(), '.amgc-update-signing-key.pem');
try {
    await access(privateKeyPath);
    throw new Error(`Ya existe una clave en ${privateKeyPath}; no se sobrescribió.`);
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
await writeFile(privateKeyPath, privateKey, { mode: 0o600, flag: 'wx' });
console.log(`Clave privada guardada fuera del repositorio: ${privateKeyPath}`);
console.log('Clave pública Ed25519 para AMGC_UPDATE_PUBLIC_KEY y el archivo de configuración:');
console.log(publicKey);
