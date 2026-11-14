import { assertUrlAccess } from "./urlAccess.js";

export function createSocketAuthorization({ verifyToken, findUser, findUrl, findSession }) {
  const authenticate = async token => {
    const claims = verifyToken(token);
    if (claims.scope) throw new Error('Authentication required');
    const user = await findUser(claims.userId);
    if (!user || user.status !== "ACTIVE" || (claims.tokenVersion !== undefined && claims.tokenVersion !== user.tokenVersion)) throw new Error("Authentication required");
    if (claims.sessionId) {
      const session = await findSession?.(claims.sessionId);
      if (!session || session.userId !== user.id || session.revoked || new Date(session.expiresAt) <= new Date()) throw new Error('Authentication required');
    }
    return { ...user, expiresAt: claims.exp ? claims.exp * 1000 : null };
  };
  return { authenticate, authorizeRoom: async (token, id) => { const user = await authenticate(token); await assertUrlAccess(id, user, findUrl); return user; } };
}
