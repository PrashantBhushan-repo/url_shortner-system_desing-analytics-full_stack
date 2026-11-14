import { z } from 'zod';
import { AssistantGatewayError } from './errors.js';

const message = z.string().max(2000).trim().min(1);
const schema = z.object({
  message,
  conversationId: z.uuid().optional(),
  // Saved conversation (signed-in users). Ownership is enforced server-side.
  threadId: z.uuid().optional(),
  execution: z.object({ idempotencyKey: z.uuid(), confirmationToken: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional(),
  tone: z.enum(['concise', 'technical', 'friendly']).default('concise'),
  pageContext: z.string().max(200).regex(/^\/(?!\/)[A-Za-z0-9/_-]*$/).default('/'),
  context: z.object({
    selectedLinkId: z.string().regex(/^[1-9][0-9]{0,18}$/).optional(),
    messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: message }).strict()).max(6).default([]),
  }).strict().optional(),
}).strict();

export function validateAssistantRequest(body) {
  const parsed = schema.safeParse(body);
  if (!parsed.success || (parsed.data.context?.messages.reduce((sum, item) => sum + item.content.length, 0) || 0) > 8000) {
    throw new AssistantGatewayError('INVALID_REQUEST', 400, 'Provide a message of 1–2000 characters, valid optional context, and no unsupported fields.');
  }
  // Context is untrusted conversational input, never identity or proof of access.
  return parsed.data;
}
