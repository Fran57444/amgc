import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    clearDesktopAuthSession,
    readDesktopAuthSession,
    writeDesktopAuthSession
} from '../electron/desktop-auth-session.js';

const testSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(Buffer.from(value).map(byte => byte ^ 0x5a)),
    decryptString: encrypted => Buffer.from(encrypted.map(byte => byte ^ 0x5a)).toString('utf8')
};

test('persists the desktop login encrypted and removes it on logout', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'amgc-auth-session-'));
    const filePath = path.join(directory, 'user-data', 'desktop-auth-session.bin');
    const authSession = {
        token: 'private-session-token',
        user: { _id: 'user-123', username: 'amgc-user' }
    };

    try {
        assert.equal(readDesktopAuthSession(filePath, testSafeStorage), null);
        writeDesktopAuthSession(filePath, testSafeStorage, authSession);
        const encryptedContents = await readFile(filePath);
        assert.equal(encryptedContents.includes(Buffer.from(authSession.token)), false);
        assert.deepEqual(readDesktopAuthSession(filePath, testSafeStorage), authSession);

        const refreshedSession = {
            ...authSession,
            token: 'refreshed-private-session-token'
        };
        writeDesktopAuthSession(filePath, testSafeStorage, refreshedSession);
        assert.deepEqual(readDesktopAuthSession(filePath, testSafeStorage), refreshedSession);

        clearDesktopAuthSession(filePath);
        assert.equal(readDesktopAuthSession(filePath, testSafeStorage), null);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('rejects invalid sessions and unavailable secure storage', () => {
    assert.throws(() => writeDesktopAuthSession('session.bin', testSafeStorage, {}), /no es válida/i);
    assert.throws(() => writeDesktopAuthSession('session.bin', {
        isEncryptionAvailable: () => false
    }, {
        token: 'private-session-token',
        user: { _id: 'user-123', username: 'amgc-user' }
    }), /almacenamiento seguro/i);
});
