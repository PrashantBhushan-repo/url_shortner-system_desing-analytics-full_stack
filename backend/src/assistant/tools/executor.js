import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prepareToolCall, toolDefinition } from './registry.js';
import { AssistantGatewayError } from '../gateway/errors.js';
import { actorBinding, digest, targetState, confirmationToken, matchesToken } from './confirmation.js';

const fail=(code,status,message)=>{throw new AssistantGatewayError(code,status,message);};
const limitsFields=['max_urls','analytics_retention_days','custom_alias_allowed','custom_domain_allowed','custom_expiry_allowed','qr_code_allowed','password_protected_links','geo_analytics','device_browser_analytics','utm_builder','api_access','csv_export','bulk_url_creation','webhooks_allowed','team_members_allowed','api_rate_limit_per_min','priority_support'];
const limitsView=limits=>Object.fromEntries(limitsFields.filter(key=>Object.hasOwn(limits||{},key)).map(key=>[key,limits[key]]));
const linkSelect={id:true,user_id:true,short_code:true,long_url:true,is_active:true,expires_at:true,created_at:true,password_hash:true,custom_domain_id:true,
  customDomain:{select:{domain:true,user_id:true,verified:true,verification_method:true,tls_ready:true}}};

export function createToolExecutor({db,policies,analytics,qr,cache,generateCode,confirmationSecret,baseUrl,creationLimit={max:100,windowMs:86400000},now=()=>new Date()}) {
  const origin=new URL(baseUrl).origin;
  const linkView=row=>({id:String(row.id),shortCode:row.short_code,longUrl:row.long_url,
    shortUrl:`${row.customDomain?.user_id===row.user_id&&row.customDomain.verified&&row.customDomain.verification_method==='dns-txt-v1'&&row.customDomain.tls_ready?'https://'+row.customDomain.domain:origin}/r/${row.short_code}`,
    isActive:row.is_active!==false,expiresAt:row.expires_at?.toISOString()||null,createdAt:row.created_at?.toISOString()||null,passwordProtected:Boolean(row.password_hash),
    status:row.is_active===false?'inactive':row.expires_at&&row.expires_at<=now()?'expired':'active'});
  async function currentActor(actor,client=db,{write=false}={}) {
    if(actor?.kind!=='user'||!Number.isFinite(actor.expiresAt)||actor.expiresAt<=now().getTime()) fail('AUTH_REQUIRED',401,'Sign in again to access your account.');
    const user=await client.user.findUnique({where:{id:actor.userId},select:{id:true,status:true,tokenVersion:true}});
    if(!user||user.tokenVersion!==actor.tokenVersion) fail('INVALID_SESSION',401,'Your session changed. Please sign in again.');
    if(user.status!=='ACTIVE') fail('ACCOUNT_UNAVAILABLE',403,'This account is not available.');
    if(write&&!actor.writeEligible) fail('WRITE_SESSION_REQUIRED',401,'Sign in again before changing links through the assistant.');
    if(actor.sessionId) {
      const session=await client.refreshToken.findUnique({where:{id:actor.sessionId},select:{userId:true,revoked:true,expiresAt:true}});
      if(!session||session.userId!==user.id||session.revoked||session.expiresAt<=now()) fail('INVALID_SESSION',401,'Your session is invalid or expired.');
    } else if(write) fail('WRITE_SESSION_REQUIRED',401,'Sign in again before changing links through the assistant.');
  }
  async function owned(client,userId,reference) {
    const row=await client.url.findFirst({where:{user_id:userId,...(reference.id?{id:BigInt(reference.id)}:{short_code:reference.shortCode})},select:linkSelect});
    if(!row) fail('LINK_NOT_FOUND',404,'This link is not available in your account.');
    return row;
  }
  async function subscription(client,userId) {
    const sub=await policies.getActiveSubscription(userId,{db:client,cache:false});
    if(!sub?.plan?.limit) fail('PLAN_UNAVAILABLE',409,'No valid plan is configured for this account.');
    return sub;
  }
  async function feature(client,userId,key) {
    if(!(await subscription(client,userId)).plan.limit[key]) fail('PLAN_LIMIT',403,'Your current plan does not include this feature.');
  }
  const lock=client=>async userId=>{await client.$executeRawUnsafe("SET LOCAL lock_timeout = '4s'");await client.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId},0))::text`;};
  const transaction=work=>db.$transaction(work,{timeout:8000,maxWait:3000});
  async function read(name,args,actor,signal) {
    signal?.throwIfAborted();
    const definition=toolDefinition(name);
    if(typeof definition.handler==='function') {
      // Plugin tool: same session re-validation as built-ins, then only the
      // allow-listed result fields leave the executor.
      if(definition.authentication==='USER') await currentActor(actor);
      const raw=await definition.handler({args,actor:Object.freeze({kind:actor?.kind,userId:actor?.userId,role:actor?.role}),db,signal,now});
      signal?.throwIfAborted();
      if(!raw||typeof raw!=='object'||Array.isArray(raw)) fail('TOOL_UNAVAILABLE',503,'This operation returned an unsupported result.');
      return Object.fromEntries(definition.resultFields.filter(field=>Object.hasOwn(raw,field)).map(field=>[field,raw[field]]));
    }
    if(name==='getPublicPlans') {
      const plans=await db.plan.findMany({where:{is_active:true},include:{limit:true},orderBy:{sort_order:'asc'},take:30});
      return {plans:plans.map(plan=>({key:plan.key,name:plan.name,currency:plan.currency,prices:{MONTHLY:plan.price_monthly,QUARTERLY:plan.price_quarterly??plan.price_monthly*3,YEARLY:plan.price_yearly??plan.price_monthly*12},priceUnit:'minor_currency_units',limits:limitsView(plan.limit)})),billingCycle:args.billingCycle||null,asOf:now().toISOString()};
    }
    await currentActor(actor);const sub=await subscription(db,actor.userId);let result;
    if(name==='getMySubscription') {
      const urlsCount=await db.url.count({where:{user_id:actor.userId,is_active:true}});
      result={plan:{key:sub.plan.key,name:sub.plan.name},status:sub.status,periodEnd:sub.id==='bypass-sub-id'?null:sub.current_period_end?.toISOString()||null,cancelAtPeriodEnd:Boolean(sub.cancel_at_period_end),managed:sub.id==='bypass-sub-id',
        usage:{urlsCount,remainingUrls:sub.plan.limit.max_urls===null?null:Math.max(0,sub.plan.limit.max_urls-urlsCount)},limits:limitsView(sub.plan.limit),asOf:now().toISOString()};
    } else if(name==='listMyLinks') {
      const where={user_id:actor.userId,...(args.search?{OR:[{short_code:{contains:args.search,mode:'insensitive'}},{long_url:{contains:args.search,mode:'insensitive'}}]}:{}),
        ...(args.status==='active'?{is_active:true,OR:[{expires_at:null},{expires_at:{gt:now()}}]}:args.status==='inactive'?{is_active:false}:args.status==='expired'?{is_active:true,expires_at:{lte:now()}}:{})};
      // Keep search and state predicates separate so neither overwrites the other.
      if(args.search&&args.status==='active') {where.AND=[{OR:[{short_code:{contains:args.search,mode:'insensitive'}},{long_url:{contains:args.search,mode:'insensitive'}}]}];}
      const rows=await db.url.findMany({where,select:linkSelect,orderBy:[{created_at:'desc'},{id:'desc'}],skip:(args.page-1)*args.limit,take:args.limit+1});
      result={links:rows.slice(0,args.limit).map(linkView),page:args.page,hasMore:rows.length>args.limit,asOf:now().toISOString()};
    } else if(name==='getMyTopLinks') {
      const cutoff=sub.plan.limit.analytics_retention_days===null?null:new Date(now().getTime()-sub.plan.limit.analytics_retention_days*86400000);
      const start=new Date(Math.max(now().getTime()-30*86400000,cutoff?.getTime()||0));
      const rows=await db.$queryRaw`SELECT u.id,u.short_code,COUNT(c.id)::text AS clicks FROM "Url" u LEFT JOIN "Click" c ON c.url_id=u.id AND c.clicked_at>=${start} AND c.clicked_at<=${now()} WHERE u.user_id=${actor.userId} AND u.is_active=true GROUP BY u.id ORDER BY COUNT(c.id) DESC,u.id LIMIT ${args.limit}`;
      result={links:rows.map(row=>({id:String(row.id),shortCode:row.short_code,totalClicks:Number(row.clicks)})),range:'30d',effectiveStart:start.toISOString(),asOf:now().toISOString()};
    } else {
      const row=await owned(db,actor.userId,args.link), link=linkView(row);
      if(name==='getLinkDetails') result={link,status:link.status,asOf:now().toISOString()};
      else if(name==='generateLinkQr') {
        await feature(db,actor.userId,'qr_code_allowed');
        if(link.status!=='active') fail('LINK_INACTIVE',410,'Choose an active, unexpired link.');
        const trackedDestination=link.shortUrl+'?src=qr';
        result={link,trackedDestination,qrDataUrl:await qr(trackedDestination)};
      } else if(name==='getLinkAnalytics') {
        const cutoff=sub.plan.limit.analytics_retention_days===null?null:new Date(now().getTime()-sub.plan.limit.analytics_retention_days*86400000);
        for(const breakdown of args.breakdowns) if(breakdown==='geo') await feature(db,actor.userId,'geo_analytics'); else if(breakdown==='devices') await feature(db,actor.userId,'device_browser_analytics');
        const metrics={};
        for(const breakdown of [...new Set(args.breakdowns)]) {
          signal?.throwIfAborted(); metrics[breakdown]=await analytics[breakdown](String(row.id),args.range,cutoff);
        }
        result={link,range:args.range,timezone:'UTC',retentionCutoff:cutoff?.toISOString()||null,metrics,status:'available',asOf:now().toISOString(),ingestionNote:'Clicks are processed asynchronously; recent events may not be included. Location, browser and bot classifications are estimates.'};
      } else fail('UNKNOWN_TOOL',400,'Unsupported operation.');
      const latest=await owned(db,actor.userId,{id:String(row.id)});
      if(targetState(latest)!==targetState(row)) fail('TARGET_CHANGED',409,'The link changed while loading this result. Please request it again.');
    }
    signal?.throwIfAborted();await currentActor(actor);
    const latestSub=await subscription(db,actor.userId);
    const planState=value=>digest([value.plan.key,limitsView(value.plan.limit),value.id==='bypass-sub-id'?null:value.current_period_end?.toISOString()||null,value.status]);
    if(planState(sub)!==planState(latestSub)) fail('PLAN_CHANGED',409,'Your plan changed while loading this result. Please retry.');
    return result;
  }
  async function recoverCache({userId}={}) {
    const rows=await db.assistantOperation.findMany({where:{...(userId?{user_id:userId}:{}),cache_cleared:false,cache_code:{not:null},OR:[{status:{in:['COMPLETED','EXPIRED']}},{status:'PREPARED',expires_at:{lte:now()}}]},take:20,orderBy:{created_at:'asc'}});
    for(const row of rows) {
      try {
        await transaction(async client=>{
          await lock(client)(row.user_id);
          const current=await client.assistantOperation.findUnique({where:{id:row.id}});
          if(!current||current.cache_cleared||(current.status==='PREPARED'&&current.expires_at>now())) return;
          await cache.clear(current.cache_code,current.id);
          await client.assistantOperation.update({where:{id:current.id},data:{cache_cleared:true,...(current.status==='PREPARED'?{status:'EXPIRED'}:{})}});
        });
      } catch { /* Leave durable pending work for the next bounded recovery pass. */ }
    }
    if(!userId&&cache.fences) for(const orphan of await cache.fences()) {
      // Account deletion cascades ledger rows. No uncommitted fence is orphaned:
      // a confirmation's PREPARED row is committed before its fence can be set.
      if(!await db.assistantOperation.findUnique({where:{id:orphan.id},select:{id:true}})) {
        try {await cache.clear(orphan.code,orphan.id);} catch {/* Compare-and-clear protects any replacement fence. */}
      }
    }
  }
  async function write(name,args,actor,conversationId,execution,signal) {
    if(!z.uuid().safeParse(conversationId).success||!z.uuid().safeParse(execution?.idempotencyKey).success) fail('WRITE_CONTEXT_REQUIRED',400,'A conversation and unique idempotency key are required for this change.');
    await currentActor(actor,db,{write:true});
    const binding=actorBinding(actor,conversationId);
    const normalized={...args,...(args.longUrl?{longUrl:new URL(args.longUrl).href}:{}),...(args.patch?{patch:{...args.patch,...(args.patch.longUrl?{longUrl:new URL(args.patch.longUrl).href}:{})}}:{})};
    const hash=digest(normalized);let fenced=null;
    try {
      const outcome=await transaction(async client=>{
        await lock(client)(actor.userId);signal?.throwIfAborted();await currentActor(actor,client,{write:true});
        const key={user_id:actor.userId,operation_key:execution.idempotencyKey};
        let operation=await client.assistantOperation.findUnique({where:{user_id_operation_key:key}});
        if(operation&&(operation.binding!==binding||operation.tool!==name||operation.arguments_hash!==hash)) fail('OPERATION_CONFLICT',409,'This idempotency key is bound to a different request or session. Check your existing links before starting a new operation.');
        if(operation?.status==='COMPLETED') {
          if(!operation.target_id) fail('LINK_NOT_FOUND',404,'The previously changed link no longer exists.');
          const row=await owned(client,actor.userId,{id:String(operation.target_id)});
          return {status:'completed',operationId:operation.id,replayed:true,link:linkView(row)};
        }
        if(operation&&(operation.status==='EXPIRED'||operation.expires_at<=now())) fail('CONFIRMATION_EXPIRED',409,'This confirmation expired. Prepare the action again with a new idempotency key.');
        let target=name==='createShortLink'?null:await owned(client,actor.userId,normalized.link);
        if(target&&target.is_active===false) fail('LINK_INACTIVE',410,'This link is already inactive.');
        if(name!=='createShortLink'&&!operation) {
          if(execution.confirmationToken) fail('CONFIRMATION_INVALID',409,'Prepare this exact action before confirming it.');
          operation={id:randomUUID(),...key,binding,tool:name,arguments_hash:hash,target_id:target.id,target_state:targetState(target),expires_at:new Date(now().getTime()+300000),status:'PREPARED',cache_code:target.short_code};
          const token=confirmationToken(operation,confirmationSecret);operation.confirmation_hash=digest(token);
          await client.assistantOperation.create({data:operation});
          return {status:'confirmation_required',operationId:operation.id,confirmationToken:token,expiresAt:operation.expires_at.toISOString(),action:name,link:linkView(target),...(normalized.patch?{patch:normalized.patch}:{})};
        }
        if(name!=='createShortLink') {
          if(targetState(target)!==operation.target_state) fail('TARGET_CHANGED',409,'The link changed after preparation. Review it and prepare a new action.');
          if(!execution.confirmationToken) return {status:'confirmation_required',operationId:operation.id,confirmationToken:confirmationToken(operation,confirmationSecret),expiresAt:operation.expires_at.toISOString(),action:name,link:linkView(target),...(normalized.patch?{patch:normalized.patch}:{})};
          if(!matchesToken(execution.confirmationToken,operation.confirmation_hash)) fail('CONFIRMATION_INVALID',409,'The confirmation does not match this action.');
        }
        await subscription(client,actor.userId);signal?.throwIfAborted();
        if(name==='createShortLink') {
          const recent=await client.url.count({where:{user_id:actor.userId,created_at:{gte:new Date(now().getTime()-creationLimit.windowMs)}}});
          if(recent>=creationLimit.max) fail('CREATION_RATE_LIMIT',429,'The account creation limit has been reached. Please wait before creating more links.');
          await policies.checkUrlLimit(actor.userId,{db:client});
          const gated=await policies.validateUrlGating(actor.userId,normalized,{db:client});
          const expiresAt=gated.expiresAt?new Date(gated.expiresAt):null;
          if(expiresAt&&expiresAt<=now()) fail('INVALID_EXPIRY',400,'Choose a future expiration date.');
          for(let attempt=0;attempt<5&&!target;attempt++) {
            const code=normalized.customAlias||generateCode();
            const rows=await client.$queryRaw`INSERT INTO "Url" (short_code,long_url,user_id,custom_alias,is_active,expires_at,custom_domain_id)
              VALUES(${code},${normalized.longUrl},${actor.userId},${Boolean(normalized.customAlias)},true,${expiresAt},${normalized.customDomainId?BigInt(normalized.customDomainId):null}) ON CONFLICT(short_code) DO NOTHING RETURNING id`;
            if(rows.length) target=await owned(client,actor.userId,{id:String(rows[0].id)});
            else if(normalized.customAlias) fail('ALIAS_CONFLICT',409,'That custom alias is already taken.');
          }
          if(!target) fail('CODE_UNAVAILABLE',503,'Could not allocate a short code. Retry with the same idempotency key.');
          operation=await client.assistantOperation.create({data:{id:randomUUID(),...key,binding,tool:name,arguments_hash:hash,target_id:target.id,status:'COMPLETED',cache_cleared:true,completed_at:now()}});
        } else {
          const patch={};
          if(name==='updateLink') {
            if(normalized.patch.longUrl) patch.long_url=normalized.patch.longUrl;
            if(Object.hasOwn(normalized.patch,'expiresAt')) {
              const gated=await policies.validateUrlGating(actor.userId,{expiresAt:normalized.patch.expiresAt},{db:client});
              if(normalized.patch.expiresAt===null&&gated.expiresAt) fail('PLAN_LIMIT',403,'Your plan does not allow removing the expiration date.');
              patch.expires_at=gated.expiresAt?new Date(gated.expiresAt):null;
              if(patch.expires_at&&patch.expires_at<=now()) fail('INVALID_EXPIRY',400,'Choose a future expiration date.');
            }
          } else patch.is_active=false;
          // Lock the row and recheck after any concurrent website update committed.
          await client.$queryRaw`SELECT id FROM "Url" WHERE id=${target.id} AND user_id=${actor.userId} FOR UPDATE`;
          target=await owned(client,actor.userId,{id:String(target.id)});
          if(targetState(target)!==operation.target_state) fail('TARGET_CHANGED',409,'The link changed. Prepare this action again.');
          await cache.fence(target.short_code,operation.id);fenced=operation;
          signal?.throwIfAborted();await currentActor(actor,client,{write:true});
          const changed=await client.url.updateMany({where:{id:target.id,user_id:actor.userId,is_active:true},data:patch});
          if(changed.count!==1) fail('TARGET_CHANGED',409,'The link changed. Prepare this action again.');
          target=await owned(client,actor.userId,{id:String(target.id)});
          await client.assistantOperation.update({where:{id:operation.id},data:{status:'COMPLETED',completed_at:now()}});
        }
        signal?.throwIfAborted();
        return {status:'completed',operationId:operation.id,replayed:false,link:linkView(target)};
      });
      try {await recoverCache({userId:actor.userId});} catch {/* A committed result remains valid; recovery retries independently. */}
      return outcome;
    } catch(error) {
      if(fenced) {
        // A commit acknowledgement can be lost. Only expire a still-PREPARED row
        // after acquiring the same lock; never overwrite a committed outcome.
        try {await transaction(async client=>{await lock(client)(actor.userId);await client.assistantOperation.updateMany({where:{id:fenced.id,status:'PREPARED'},data:{status:'EXPIRED'}});});await recoverCache({userId:actor.userId});}catch{/* Recovery remains durable. */}
      }
      throw error;
    }
  }
  return {
    recoverCache,
    async execute({name,args,actor,conversationId,execution,signal}) {
      const prepared=prepareToolCall(name,args,actor), definition=toolDefinition(name);
      const outerSignal=signal;
      signal=outerSignal?AbortSignal.any([outerSignal,AbortSignal.timeout(definition.timeoutMs)]):AbortSignal.timeout(definition.timeoutMs);
      let abort;
      try {
        signal.throwIfAborted();
        const work=definition.risk==='READ'?read(name,prepared.arguments,actor,signal):write(name,prepared.arguments,actor,conversationId,execution,signal);
        const stopped=new Promise((_,reject)=>{abort=()=>reject(new AssistantGatewayError('TOOL_TIMEOUT',504,'The operation outcome is not yet confirmed. Retry a write with the same idempotency key.'));signal.addEventListener('abort',abort,{once:true});});
        const data=await Promise.race([work,stopped]);
        signal.throwIfAborted();
        if(Buffer.byteLength(JSON.stringify(data),'utf8')>131072) fail('RESULT_TOO_LARGE',503,'The result is too large. Request a smaller report.');
        return data;
      } catch(error) {
        if(error instanceof AssistantGatewayError||signal?.aborted) throw error;
        if(error?.errorCode==='PLAN_LIMIT') fail('PLAN_LIMIT',403,'The requested change exceeds your current plan permissions or quota.');
        fail('TOOL_UNAVAILABLE',503,'This operation could not be confirmed. Retry a write with the same idempotency key; do not assume it failed or succeeded.');
      } finally {if(abort) signal.removeEventListener('abort',abort);}
    },
  };
}
