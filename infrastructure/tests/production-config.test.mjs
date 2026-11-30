import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readProductionFile, productionPlan, parseProductionText } from '../scripts/production-config.mjs';
const fixture=()=>({NODE_ENV:'production',DOMAIN:'short.example.com',BASE_URL:'https://short.example.com',CLIENT_URL:'https://short.example.com',LETSENCRYPT_EMAIL:'operator@example.com',DATABASE_URL:'postgresql://app:password@db:5432/app',REDIS_URL:'redis://redis:6379',JWT_SECRET:'a'.repeat(64),OBSERVABILITY_ENABLED:'true'});
test('SSM plan keeps monitoring/registry/geoip secrets out of app runtime and omits empty parameters',()=>{
  const values={...fixture(),OTLP_ENDPOINT:'https://otlp.grafana.net/otlp',OTLP_USERNAME:'123',OTLP_PASSWORD:'synthetic-cloud-token',OBS_POSTGRES_PASSWORD:'b'.repeat(64),GHCR_PULL_TOKEN:'synthetic-pull-token',MAXMIND_ACCOUNT_ID:'123',MAXMIND_LICENSE_KEY:'synthetic-license',VITE_API_URL:'/api',DOCKER_DATABASE_URL:'not-a-production-input'};
  const plan=productionPlan(values),runtime=plan.parameters.find(p=>p.suffix==='runtime-env');
  assert.equal(plan.parameters.length,4);for(const secret of ['synthetic-cloud-token','synthetic-pull-token','synthetic-license','not-a-production-input'])assert.equal(runtime.value.includes(secret),false);
  assert.equal(productionPlan(fixture()).preserveMonitoring,true);assert.equal(productionPlan(fixture()).parameters.length,1);
});
test('bad production settings, partial monitoring and oversized parameters fail before upload',()=>{
  for(const changes of [{NODE_ENV:'development'},{BYPASS_EMAIL_ERROR:'true'},{CLIENT_URL:'http://localhost:5173'},{OTLP_PASSWORD:'partial'},{JWT_SECRET:'short'},{ASSISTANT_GENERATION_ENABLED:'true'},{LARGE:'x'.repeat(5000)}])assert.throws(()=>productionPlan({...fixture(),...changes}));
});
test('parser preserves literal secrets and rejects duplicate names without displaying values',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pburls-config-test-')),file=path.join(dir,'config');t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir);});
  fs.writeFileSync(file,`SECRET='literal$with#symbols'\nNAME="quoted value"\n`);assert.equal(readProductionFile(file).SECRET,'literal$with#symbols');
  fs.writeFileSync(file,'SECRET=first\nSECRET=second\n');assert.throws(()=>readProductionFile(file),/Duplicate setting: SECRET/);
});

test('answer evaluation worker is on in production by default; an explicit false is kept; invalid values fail', () => {
  const runtimeOf = values => parseProductionText(productionPlan(values).parameters.find(p => p.suffix === 'runtime-env').value);
  assert.equal(runtimeOf(fixture()).ASSISTANT_EVAL_ENABLED, 'true');
  assert.equal(runtimeOf({ ...fixture(), ASSISTANT_EVAL_ENABLED: 'false' }).ASSISTANT_EVAL_ENABLED, 'false');
  assert.throws(() => productionPlan({ ...fixture(), ASSISTANT_EVAL_ENABLED: 'yes' }), /Invalid ASSISTANT_EVAL_ENABLED/);
});
