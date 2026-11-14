// Standalone Redis scripts: cached reads/fills and mutations share a generation.
// A durable-operation fence has NO expiry: a crash degrades to PostgreSQL reads
// until reconciliation, rather than reviving a stale destination after a timer.
export const CACHE_READ = `return {redis.call('GET',KEYS[1]) or '',redis.call('GET',KEYS[2]) or '0'}`;
export const CACHE_FILL = `
if redis.call('EXISTS',KEYS[3])==1 then return 0 end
if (redis.call('GET',KEYS[2]) or '0')~=ARGV[3] then return 0 end
redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[2]);return 1`;
export const CACHE_INVALIDATE = `redis.call('INCR',KEYS[2]);return redis.call('DEL',KEYS[1])`;
export const CACHE_FENCE = `
local owner=redis.call('GET',KEYS[3])
if owner and owner~=ARGV[1] then return 0 end
if not owner then redis.call('SET',KEYS[3],ARGV[1]);redis.call('INCR',KEYS[2]) end
redis.call('DEL',KEYS[1]);return 1`;
export const CACHE_UNFENCE = `
local owner=redis.call('GET',KEYS[3])
if owner and owner~=ARGV[1] then return 0 end
redis.call('INCR',KEYS[2]);redis.call('DEL',KEYS[1]);redis.call('DEL',KEYS[3]);return 1`;
export const cacheKeys = code => [`short:${code}`,`short-generation:${code}`,`short-write:${code}`];
