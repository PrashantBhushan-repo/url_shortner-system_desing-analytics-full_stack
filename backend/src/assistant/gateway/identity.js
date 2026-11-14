import { AssistantGatewayError } from './errors.js';

const denied = () => new AssistantGatewayError('INVALID_SESSION', 401, 'Your session is invalid or expired. Please sign in again.');

export function createIdentityResolver({ verifyToken, findUser, findSession, now = Date.now }) {
  return async function resolveIdentity(header, signal) {
    if (header === undefined) return Object.freeze({ kind: 'guest' });
    if (typeof header !== 'string' || header.length > 4096 || !/^Bearer [^\s]+$/i.test(header)) throw denied();
    let claims;
    try { claims = verifyToken(header.slice(7)); } catch { throw denied(); }
    if (!claims || typeof claims.userId !== 'string' || !claims.userId || claims.userId.length > 128 || claims.scope !== undefined || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now() || (claims.sessionId !== undefined && (typeof claims.sessionId !== 'string' || !claims.sessionId || claims.sessionId.length > 128))) throw denied();
    signal?.throwIfAborted();
    const user = await findUser(claims.userId);
    signal?.throwIfAborted();
    if (!user || (claims.tokenVersion !== undefined && claims.tokenVersion !== user.tokenVersion)) throw denied();
    if (user.status !== 'ACTIVE') throw new AssistantGatewayError('ACCOUNT_UNAVAILABLE', 403, 'This account cannot access the assistant.');
    if (claims.sessionId) {
      const session = await findSession(claims.sessionId);
      signal?.throwIfAborted();
      if (!session || session.userId !== user.id || session.revoked || !(new Date(session.expiresAt).getTime() > now())) throw denied();
    }
    // Legacy unscoped access tokens without sessionId retain their existing short JWT expiry.
    return Object.freeze({ kind: 'user', userId: user.id, role: user.role, sessionId: claims.sessionId || null, tokenVersion: user.tokenVersion, expiresAt: claims.exp * 1000,
      writeEligible: Boolean(claims.sessionId && Number.isInteger(claims.tokenVersion) && claims.tokenVersion === user.tokenVersion) });
  };
}
