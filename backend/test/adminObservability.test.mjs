import assert from 'node:assert/strict';
import {test} from 'node:test';
import {traceViewerSettings} from '../src/controllers/adminObservability.controller.js';
test('local traces use Grafana and production requires a configured HTTPS viewer without credentials',()=>{
 assert.equal(traceViewerSettings({NODE_ENV:'development'}).exploreUrl,'http://localhost:3001/explore');
 assert.equal(traceViewerSettings({NODE_ENV:'production'}).configured,false);
 assert.equal(traceViewerSettings({NODE_ENV:'production',GRAFANA_URL:'https://stack.grafana.net/'}).exploreUrl,'https://stack.grafana.net/explore');
 for(const url of ['javascript:alert(1)','http://stack.grafana.net','https://user:password@stack.grafana.net','https://stack.grafana.net/?token=secret'])assert.equal(traceViewerSettings({NODE_ENV:'production',GRAFANA_URL:url}).configured,false);
});
