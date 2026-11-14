export class AssistantGatewayError extends Error {
  constructor(code, status, message, retryAfter = null) {
    super(message);
    this.name = 'AssistantGatewayError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export const unavailable = () => new AssistantGatewayError('ASSISTANT_UNAVAILABLE', 503, 'The assistant is temporarily unavailable. Please try again later.', 5);

export function sendGatewayError(res, error, requestId) {
  if (res.headersSent || res.destroyed) return;
  const known = error instanceof AssistantGatewayError;
  const status = known ? error.status : error.type === 'entity.too.large' ? 413 : error instanceof SyntaxError && error.status === 400 ? 400 : 503;
  const code = known ? error.code : status === 413 ? 'BODY_TOO_LARGE' : status === 400 ? 'INVALID_JSON' : 'ASSISTANT_UNAVAILABLE';
  if (known && error.retryAfter) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfter))));
  res.status(status).json({ success: false, requestId, category: null, outcome: status === 429 ? 'RATE_LIMITED' : status === 401 ? 'AUTH_REQUIRED' : 'ERROR', code, message: known ? error.message : status === 413 ? 'The request body is too large.' : status === 400 ? 'Provide a valid JSON object.' : 'The assistant is temporarily unavailable. Please try again later.' });
}
