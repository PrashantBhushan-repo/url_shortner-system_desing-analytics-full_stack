export async function evaluateRetrieval({retrieve,fixture,now=()=>performance.now(),signal}) {
  const cases=[];
  for(const item of fixture.cases) {
    signal?.throwIfAborted(); const start=now();
    const result=await retrieve(item.question,{signal});
    const rank=result.sections?.findIndex(section=>item.expectedArticleIds.includes(section.articleId))??-1;
    const found=new Set((result.sections||[]).map(section=>section.articleId));
    cases.push({id:item.id,status:result.status,latencyMs:Math.round((now()-start)*100)/100,
      recall:item.expectedArticleIds.filter(id=>found.has(id)).length/item.expectedArticleIds.length,
      reciprocalRank:rank<0?0:1/(rank+1)});
  }
  const latency=cases.map(item=>item.latencyMs).sort((a,b)=>a-b), count=cases.length;
  const percentile=p=>count?latency[Math.max(0,Math.ceil(p*count)-1)]:null;
  return {schemaVersion:1,evaluation:'retrieval-only-not-answer-quality',cases:count,
    recallAtK:count?cases.reduce((sum,item)=>sum+item.recall,0)/count:null,
    meanReciprocalRank:count?cases.reduce((sum,item)=>sum+item.reciprocalRank,0)/count:null,
    latencyMs:{p50:percentile(.5),p95:percentile(.95),p99:percentile(.99)},results:cases};
}
