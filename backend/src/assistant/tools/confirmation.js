import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
export const canonical = value => JSON.stringify(normalize(value));
function normalize(value) {
  if(Array.isArray(value)) return value.map(normalize);
  if(value&&typeof value==='object') return Object.fromEntries(Object.keys(value).sort().filter(key=>value[key]!==undefined).map(key=>[key,normalize(value[key])]));
  return value;
}
export const digest = value => createHash('sha256').update(typeof value==='string'?value:canonical(value)).digest('hex');
export const actorBinding = (actor,conversationId) => digest([actor.userId,actor.sessionId,actor.tokenVersion,conversationId]);
export const targetState = row => digest([String(row.id),row.user_id,row.short_code,row.long_url,row.is_active,row.expires_at?.toISOString()||null,row.password_hash,String(row.custom_domain_id||'')]);
export function confirmationToken(operation,secret) {
  if(typeof secret!=='string'||secret.length<32) throw Error('A strong server-side confirmation secret is required');
  return createHmac('sha256',secret).update(canonical([operation.id,operation.binding,operation.tool,operation.arguments_hash,operation.target_state,operation.expires_at.toISOString()])).digest('hex');
}
export const matchesToken = (token,hash) => typeof token==='string'&&/^[a-f0-9]{64}$/.test(token)&&typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)&&timingSafeEqual(Buffer.from(digest(token),'hex'),Buffer.from(hash,'hex'));
