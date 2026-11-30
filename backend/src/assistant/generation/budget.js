import { randomUUID } from 'node:crypto';
import { AssistantGatewayError } from '../gateway/errors.js';
import { digest } from '../tools/confirmation.js';
import { recordProviderUsage } from '../telemetry/usage.js';

const positive=value=>Number.isSafeInteger(value)&&value>0&&value<=1000000000;
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=1000000000;

// Upfront token reservation for one provider call (IMPROVEMENT_PLAN A1).
// Previously the reservation was JSON bytes + 1024, i.e. every byte of quoting and field names counted as a token, which
// reserved ~5x the real usage and made the daily budget run out early. Now only the text the model actually reads is
// counted, still on the generous side so settle() rarely needs to add to the bucket:
// - ASCII: 1 token per 3 characters (Gemini averages ~4 for English, so this over-reserves by about a third);
// - any non-ASCII character counts as a full token (Hindi, CJK and emoji can tokenize at ~1 per character);
// - object keys count as ASCII text (tool parameter names and schema fields are read by the model);
// - 8 tokens of framing per string, 32 per request;
// - output: the call's own maxOutputTokens (planner/narration calls ask for less than the default).
// Overruns are still recorded honestly at settle time, so an underestimate can never hide spend.
export function estimateCallTokens(body,{kind='generation',defaultOutputTokens=0}={}) {
  let ascii=0,other=0,strings=0;
  const walk=value=>{
    if(typeof value==='string'){strings++;for(const ch of value)ch.charCodeAt(0)<128?ascii++:other++;}
    else if(Array.isArray(value)) value.forEach(walk);
    else if(value&&typeof value==='object') for(const [key,item] of Object.entries(value)) {ascii+=key.length;walk(item);}
  };
  // generationConfig is settings, not prompt, except the JSON schema the model must follow.
  const {generationConfig,...prompt}=body??{};
  walk(prompt);walk(generationConfig?.responseJsonSchema);
  const inputTokens=Math.ceil(ascii/3)+other+8*strings+32;
  const outputTokens=kind==='generation'?(body?.generationConfig?.maxOutputTokens??defaultOutputTokens):0;
  return {inputTokens,outputTokens,thinkingTokens:0};
}
// cachedTokens (A6) are the part of inputTokens Gemini served from its prompt cache. They are priced at
// rates.cachedInput only when that rate is configured; otherwise at the full input rate (never under-costs).
export function usageCost({inputTokens,outputTokens=0,thinkingTokens=0,cachedTokens=0},rates) {
  if(![inputTokens,outputTokens,thinkingTokens,cachedTokens].every(count)||cachedTokens>inputTokens||!positive(rates.input)||!positive(rates.output)||(rates.cachedInput!==undefined&&!positive(rates.cachedInput))) throw Error('Invalid usage/rate units');
  const cachedRate=BigInt(rates.cachedInput??rates.input);
  return Number((BigInt(inputTokens-cachedTokens)*BigInt(rates.input)+BigInt(cachedTokens)*cachedRate+(BigInt(outputTokens)+BigInt(thinkingTokens))*BigInt(rates.output)+999999n)/1000000n);
}
export function parseProviderUsage(data,kind) {
  const usage=data?.usageMetadata;
  if(!usage||!count(usage.promptTokenCount)||!count(usage.totalTokenCount)) return null;
  const inputTokens=usage.promptTokenCount;
  if(kind==='embedding') return usage.totalTokenCount===inputTokens?{inputTokens,outputTokens:0,thinkingTokens:0}:null;
  if(!count(usage.candidatesTokenCount)) return null;
  const outputTokens=usage.candidatesTokenCount;
  const thinkingTokens=usage.thoughtsTokenCount??(usage.totalTokenCount-inputTokens-outputTokens);
  if(!count(thinkingTokens)||inputTokens+outputTokens+thinkingTokens!==usage.totalTokenCount) return null;
  // cachedContentTokenCount is a subset of promptTokenCount (implicit or explicit prompt caching).
  const cachedTokens=usage.cachedContentTokenCount??0;
  if(!count(cachedTokens)||cachedTokens>inputTokens) return null;
  return {inputTokens,outputTokens,thinkingTokens,cachedTokens};
}

// PostgreSQL is the durable authority. The earlier Redis budget remains available
// to old tests, but runtime provider calls never depend on Redis persistence alone.
//
// Concurrency design (no global lock):
//   Each bucket (global day, actor day) is charged with ONE conditional upsert:
//     INSERT … ON CONFLICT (key) DO UPDATE SET tokens = tokens + Δ
//       WHERE tokens + Δ <= ceiling … RETURNING key
//   PostgreSQL row-locks the bucket and re-evaluates the WHERE against the
//   latest committed row, so check-and-increment is atomic per bucket. An empty
//   RETURNING means the ceiling would be exceeded → the transaction rolls back.
//   Buckets are always touched in the same order (global → actor) in reserve
//   and settle, so concurrent transactions cannot deadlock.
//   Previously every reservation in the deployment queued behind one advisory
//   lock for the day and took ~9 round trips; now it is ~5, with contention
//   limited to the brief row lock on each bucket.
const LIMIT_REACHED=()=>new AssistantGatewayError('MODEL_DAILY_BUDGET_LIMIT',429,'The assistant provider budget has been reached. Please try later.');
const utcDay=(now=new Date())=>now.toISOString().slice(0,10);

export class DurableUsageBudget {
  constructor({db,settings,now=()=>new Date()}) {this.db=db;this.settings=settings;this.now=now;}
  async transaction(work) {return this.db.$transaction(work,{timeout:5000,maxWait:2000});}
  async reserve({requestId,actorHash,kind,model,estimate,rates}) {
    if(!/^[a-f0-9-]{36}$/.test(requestId)||!/^[a-f0-9]{64}$/.test(actorHash)||!['embedding','generation'].includes(kind)||!/^gemini-[a-z0-9.-]+$/.test(model)) throw Error('Invalid internal provider reservation');
    const tokens=estimate.inputTokens+estimate.outputTokens+estimate.thinkingTokens,cost=usageCost(estimate,rates),s=this.settings;
    if(![s.globalTokens,s.globalCost,s.actorTokens,s.actorCost].every(positive)||!positive(tokens)||!positive(cost)) throw new AssistantGatewayError('MODEL_BUDGET_DISABLED',503,'Provider execution is not enabled.');
    const day=utcDay(this.now());
    const global=`global:${day}`,actor=`actor:${actorHash}:${day}`;
    const t=BigInt(tokens),c=BigInt(cost);
    return this.transaction(async tx=>{
      for(const [key,maxTokens,maxCost] of [[global,s.globalTokens,s.globalCost],[actor,s.actorTokens,s.actorCost]]) {
        const charged=await tx.$queryRaw`
          INSERT INTO "AssistantUsageDay" (key,tokens,cost_micros)
          SELECT ${key},${t},${c} WHERE ${t}<=${BigInt(maxTokens)} AND ${c}<=${BigInt(maxCost)}
          ON CONFLICT (key) DO UPDATE
            SET tokens="AssistantUsageDay".tokens+EXCLUDED.tokens,cost_micros="AssistantUsageDay".cost_micros+EXCLUDED.cost_micros
            WHERE "AssistantUsageDay".tokens+EXCLUDED.tokens<=${BigInt(maxTokens)} AND "AssistantUsageDay".cost_micros+EXCLUDED.cost_micros<=${BigInt(maxCost)}
          RETURNING key`;
        if(!charged.length) throw LIMIT_REACHED();
      }
      const id=randomUUID();
      await tx.$executeRaw`INSERT INTO "AssistantUsageCall"
        (id,request_id,actor_hash,kind,model,pricing_hash,input_rate,output_rate,global_bucket,actor_bucket,reserved_tokens,reserved_cost,status)
        VALUES (${id}::uuid,${requestId}::uuid,${actorHash},${kind},${model},${digest(rates)},${BigInt(rates.input)},${BigInt(rates.output)},${global},${actor},${t},${c},'RESERVED')`;
      return {id,rates,kind,model};
    });
  }
  async settle(reservation,usage,{dispatched=true}={}) {
    const finishedAt=this.now();
    const outcome=await this.transaction(async tx=>{
      if(!usage) {
        const marked=await tx.$queryRaw`UPDATE "AssistantUsageCall" SET status='UNKNOWN',dispatched=${dispatched},finished_at=${finishedAt}
          WHERE id=${reservation.id}::uuid AND status<>'SETTLED' RETURNING id`;
        if(!marked.length) {await this.#explainMiss(tx,reservation);return null;}
        return {status:'unknown'};
      }
      const tokens=usage.inputTokens+usage.outputTokens+usage.thinkingTokens,cost=usageCost(usage,reservation.rates);
      // Pricing is frozen at reservation: the hash check inside the UPDATE
      // guarantees reservation.rates equal the stored rates.
      const rows=await tx.$queryRaw`UPDATE "AssistantUsageCall" SET status='SETTLED',dispatched=${dispatched},
          input_tokens=${BigInt(usage.inputTokens)},output_tokens=${BigInt(usage.outputTokens)},thinking_tokens=${BigInt(usage.thinkingTokens)},cached_tokens=${BigInt(usage.cachedTokens??0)},
          actual_tokens=${BigInt(tokens)},actual_cost=${BigInt(cost)},finished_at=${finishedAt}
        WHERE id=${reservation.id}::uuid AND status<>'SETTLED' AND pricing_hash=${digest(reservation.rates)}
        RETURNING global_bucket,actor_bucket,reserved_tokens,reserved_cost`;
      const call=rows[0];
      if(!call) {await this.#explainMiss(tx,reservation);return null;}
      // Record overruns honestly, even when the configured ceiling was exceeded.
      const dt=BigInt(tokens)-call.reserved_tokens,dc=BigInt(cost)-call.reserved_cost;
      if(dt||dc) for(const key of [call.global_bucket,call.actor_bucket]) {
        await tx.$executeRaw`UPDATE "AssistantUsageDay" SET tokens=tokens+${dt},cost_micros=cost_micros+${dc} WHERE key=${key}`;
      }
      return {status:'settled',costMicros:cost};
    });
    // Emitted only after commit so a rolled-back settlement is never counted.
    if(outcome) recordProviderUsage({kind:reservation.kind,model:reservation.model,usage,costMicros:outcome.costMicros,status:outcome.status});
  }
  // Zero rows updated: already settled (idempotent no-op), missing, or repriced.
  async #explainMiss(tx,reservation) {
    const call=(await tx.$queryRaw`SELECT status,pricing_hash FROM "AssistantUsageCall" WHERE id=${reservation.id}::uuid`)[0];
    if(!call) throw Error('Missing durable provider reservation');
    if(call.status==='SETTLED') return;
    if(call.pricing_hash!==digest(reservation.rates)) throw Error('Provider pricing profile changed');
    throw Error('Provider reservation could not be settled');
  }
  async summary(requestId,actorHash) {
    const rows=await this.db.assistantUsageCall.findMany({where:{request_id:requestId,actor_hash:actorHash},select:{status:true,dispatched:true,actual_tokens:true,reserved_tokens:true,actual_cost:true,reserved_cost:true}});
    return {providerAttempts:rows.filter(row=>row.dispatched).length,reservations:rows.length,unresolvedReservations:rows.filter(row=>row.status==='RESERVED').length,knownTokens:rows.reduce((sum,row)=>sum+Number(row.actual_tokens||0n),0),
      estimatedCostMicros:rows.reduce((sum,row)=>sum+Number(row.actual_cost??row.reserved_cost),0),uncertainCalls:rows.filter(row=>row.status!=='SETTLED').length,
      costBasis:'configured-rate-estimate-not-provider-invoice'};
  }
}
