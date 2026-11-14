import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frontendEnvironment } from '../env.mjs';
test('frontend exposes only allowlisted values from the selected root mode without changing NODE_ENV',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pburls-public-env-'));
  const files={'.env.development':'NODE_ENV=development\nVITE_API_URL=/dev-api\nDEV_API_PROXY_TARGET=http://localhost:5009\nGEMINI_API_KEY=synthetic-private-key\nVITE_PRIVATE_SECRET=synthetic-secret\n','.env.production':'NODE_ENV=production\nVITE_API_URL=/api\n','.env':'VITE_API_URL=/legacy\n'};
  for(const [name,text]of Object.entries(files))fs.writeFileSync(path.join(dir,name),text);
  t.after(()=>{for(const name of Object.keys(files))fs.unlinkSync(path.join(dir,name));fs.rmdirSync(dir);});
  const before=process.env.NODE_ENV;
  assert.deepEqual(frontendEnvironment(dir,'development',{}),{apiUrl:'/dev-api',proxyTarget:'http://localhost:5009'});
  assert.equal(frontendEnvironment(dir,'production',{}).apiUrl,'/api');
  assert.equal(frontendEnvironment(dir,'test',{}).apiUrl,'/api');
  assert.equal(frontendEnvironment(dir,'development',{VITE_API_URL:'/injected'}).apiUrl,'/injected');
  assert.equal(process.env.NODE_ENV,before);
});
