import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createAccessToken, verifyDesktopTokenForRefresh } from '../backend/accessToken.js';

test('persistent desktop access tokens do not expire', () => {
    const token = createAccessToken({ _id: 'user-id' }, 'a'.repeat(32), true);

    assert.equal(jwt.decode(token).exp, undefined);
});

test('regular access tokens retain their seven-day expiry', () => {
    const token = createAccessToken({ _id: 'user-id' }, 'a'.repeat(32));
    const payload = jwt.decode(token);

    assert.equal(payload.exp - payload.iat, 7 * 24 * 60 * 60);
});

test('desktop refresh accepts an expired signed token but rejects an invalid signature', () => {
    const secret = 'a'.repeat(32);
    const expiredToken = jwt.sign({}, secret, { subject: 'user-id', expiresIn: -1 });

    assert.equal(verifyDesktopTokenForRefresh(expiredToken, secret).sub, 'user-id');
    assert.throws(() => verifyDesktopTokenForRefresh(expiredToken, 'b'.repeat(32)));
});
