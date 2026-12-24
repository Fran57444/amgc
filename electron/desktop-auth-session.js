import {
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync
} from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function assertEncryptionAvailable(safeStorage) {
    if (!safeStorage?.isEncryptionAvailable()) {
        throw new Error('El almacenamiento seguro de sesiones no está disponible.');
    }
}

function isValidDesktopAuthSession(session) {
    return session
        && typeof session === 'object'
        && !Array.isArray(session)
        && typeof session.token === 'string'
        && session.token.trim().length > 0
        && session.token.length <= 8192
        && session.user
        && typeof session.user === 'object'
        && !Array.isArray(session.user)
        && typeof session.user._id === 'string'
        && session.user._id.length > 0
        && typeof session.user.username === 'string';
}

export function readDesktopAuthSession(filePath, safeStorage) {
    let encryptedSession;
    try {
        encryptedSession = readFileSync(filePath);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }

    assertEncryptionAvailable(safeStorage);
    const session = JSON.parse(safeStorage.decryptString(encryptedSession));
    if (!isValidDesktopAuthSession(session)) {
        throw new Error('La sesión de escritorio guardada no tiene un formato válido.');
    }
    return session;
}

export function writeDesktopAuthSession(filePath, safeStorage, session) {
    if (!isValidDesktopAuthSession(session)) {
        throw new Error('La sesión de escritorio que se intenta guardar no es válida.');
    }
    assertEncryptionAvailable(safeStorage);

    const directory = path.dirname(filePath);
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    mkdirSync(directory, { recursive: true });
    try {
        writeFileSync(temporaryPath, safeStorage.encryptString(JSON.stringify(session)), {
            flag: 'wx',
            mode: 0o600
        });
        renameSync(temporaryPath, filePath);
    } catch (error) {
        try {
            unlinkSync(temporaryPath);
        } catch (cleanupError) {
            if (cleanupError.code !== 'ENOENT') {
                throw new AggregateError(
                    [error, cleanupError],
                    'No se pudo guardar ni limpiar el archivo temporal de la sesión.'
                );
            }
        }
        throw error;
    }
}

export function clearDesktopAuthSession(filePath) {
    try {
        unlinkSync(filePath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}
