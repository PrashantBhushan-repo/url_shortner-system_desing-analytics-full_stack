import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { UAParser } from 'ua-parser-js';
import { browserBrandHeader, resolveBrowserIdentity } from '../src/utils/browserIdentity.js';

const chromiumUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
test('Brave is identifiable when its brand is volunteered, but cannot be inferred from an identical Chrome user agent', () => {
  const parsed = new UAParser(chromiumUA).getBrowser();
  assert.equal(resolveBrowserIdentity(parsed).name, 'Chrome');
  const brave = resolveBrowserIdentity(parsed, '"Chromium";v="137", "Not/A)Brand";v="24", "Brave";v="137"');
  assert.deepEqual(brave, { name:'Brave',version:'137',source:'client-hints' });
});
test('explicit brands beat generic Chromium regardless of header order', () => {
  const parsed = { name:'Chrome',version:'137.0' };
  for (const [brand, name] of [['Microsoft Edge','Edge'],['Opera','Opera'],['Vivaldi','Vivaldi'],['Samsung Internet','Samsung Internet'],['Google Chrome','Chrome']]) {
    const header = `"Chromium";v="137", "${brand}";v="138"`;
    assert.equal(resolveBrowserIdentity(parsed,header).name,name);
    assert.equal(resolveBrowserIdentity(parsed,header.split(', ').reverse().join(', ')).name,name);
  }
});
test('Firefox, Safari, iOS identities and missing/malformed headers retain parser fallback', () => {
  const samples = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:137.0) Gecko/20100101 Firefox/137.0','Firefox'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15','Safari'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/137.0.0.0 Mobile/15E148 Safari/604.1','Mobile Chrome'],
  ];
  for (const [ua,name] of samples) assert.equal(resolveBrowserIdentity(new UAParser(ua).getBrowser()).name,name);
  for (const value of [null,undefined,[], 'x'.repeat(1025),'"Brave";v="137"\nspoof','"Not/A)Brand";v="24"','malformed']) assert.equal(resolveBrowserIdentity({name:'Safari',version:'18'},value).name,'Safari');
  assert.equal(resolveBrowserIdentity().name,'Unknown');
  assert.equal(browserBrandHeader(['Brave']), '');
});

let queryOptions=[];
mock.module('../src/telemetry/database.js',{namedExports:{observePrismaQuery:()=>{},registerPrismaMetrics:client=>client,withSlowQueryContext:client=>client}});
class PrismaClient {
  $on() {}
  click={groupBy:async options=>{queryOptions.push(options);return Array.from({length:12},(_,index)=>({device_type:`device-${index}`,browser:`browser-${index}`,operating_system:`os-${index}`,_count:{id:1}}));}};
}
mock.module('../src/generated/prisma/index.js',{namedExports:{PrismaClient}});
const {getUrlDevices}=await import('../src/services/analytics.service.js');
test('audience reports retain all categories so the UI can group small browsers into Other without dropping clicks',async()=>{
  queryOptions=[];
  const data=await getUrlDevices('42','7d');
  assert.equal(data.browsers.length,12);
  assert.equal(data.browsers.reduce((sum,row)=>sum+row.count,0),12);
  assert.ok(queryOptions.every(options=>options.take===undefined));
});
