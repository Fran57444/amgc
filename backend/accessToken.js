import jwt from 'jsonwebtoken';

export function createAccessToken(user, jwtSecret, persistent = false) {
  const options = { subject: String(user._id) };
  if (!persistent) options.expiresIn = '7d';
  return jwt.sign({}, jwtSecret, options);
}

export function verifyDesktopTokenForRefresh(token, jwtSecret) {
  return jwt.verify(token, jwtSecret, { ignoreExpiration: true });
}
