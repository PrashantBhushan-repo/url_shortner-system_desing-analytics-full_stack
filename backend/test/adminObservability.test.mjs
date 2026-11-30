import assert from 'node:assert/strict';
import {test} from 'node:test';
import {traceViewerSettings,traceDeepLink} from '../src/controllers/adminObservability.controller.js';
test('trace deep links validate input and embed the Tempo query',()=>{
 const env={NODE_ENV:'production',GRAFANA_URL:'https://stack.grafana.net',GRAFANA_TEMPO_UID:'grafanacloud-traces'};
 const id='0123456789abcdef0123456789ABCDEF';
 const byId=traceDeepLink({traceId:id},env);
 assert.ok(byId.startsWith('https://stack.grafana.net/explore?'));
 assert.ok(decodeURIComponent(byId).includes(id.toLowerCase()));
 assert.ok(decodeURIComponent(traceDeepLink({service:'pburls-worker'},env)).includes('resource.service.name = \\"pburls-worker\\"'));
 assert.equal(traceDeepLink({traceId:'not-a-trace'},env),null);
 assert.equal(traceDeepLink({service:'evil" } | {'},env),null);
 assert.equal(traceDeepLink({traceId:id},{NODE_ENV:'production'}),null);
 assert.equal(traceDeepLink({traceId:id},{...env,GRAFANA_TEMPO_UID:undefined}),'https://stack.grafana.net/explore');
});
test('local traces use Grafana and production requires a configured HTTPS viewer without credentials',()=>{
 assert.equal(traceViewerSettings({NODE_ENV:'development'}).exploreUrl,'http://localhost:3001/explore');
 assert.equal(traceViewerSettings({NODE_ENV:'production'}).configured,false);
 assert.equal(traceViewerSettings({NODE_ENV:'production',GRAFANA_URL:'https://stack.grafana.net/'}).exploreUrl,'https://stack.grafana.net/explore');
 for(const url of ['javascript:alert(1)','http://stack.grafana.net','https://user:password@stack.grafana.net','https://stack.grafana.net/?token=secret'])assert.equal(traceViewerSettings({NODE_ENV:'production',GRAFANA_URL:url}).configured,false);
});
