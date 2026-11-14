// Separate assistant confirmations/context from login-token rotation when configured.
export function assistantServerSecret(env = process.env, fallback) {
  const value = env.ASSISTANT_SERVER_SECRET || fallback;
  if (typeof value !== 'string' || value.length < 32 || value.trim() !== value) throw Error('Configure ASSISTANT_SERVER_SECRET with at least 32 private random characters');
  return value;
}
