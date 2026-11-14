import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE_PATH||'../../.artifacts/observability/location-qa/node_modules/playwright');
const jsQR=require(process.env.QR_DECODER_MODULE_PATH||'../../.artifacts/observability/qr-qa/node_modules/jsqr');
const {PNG}=require('../../.artifacts/observability/qr-qa/node_modules/pngjs');
const vite=await createServer({configFile:fileURLToPath(new URL('../vite.config.js',import.meta.url)),server:{host:'127.0.0.1',port:0,strictPort:false}});
await vite.listen(); const base=`http://127.0.0.1:${vite.httpServer.address().port}`;
let browser;
try {
  browser=await chromium.launch({headless:true,channel:'chrome'});
  const context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true});
  await context.addInitScript(()=>localStorage.setItem('pburls_access_token','qr-test-fixture'));
  await context.route('**/socket.io/**',route=>route.abort());
  await context.route('**/api/**',route=>{
    const path=new URL(route.request().url()).pathname;
    let data;
    if(path.endsWith('/auth/profile')) data={id:'qa-owner',name:'QR QA',email:'qa@example.invalid',role:'USER'};
    else if(path.endsWith('/subscription')) data={limits:{qr_code_allowed:true},usage:{urlsCount:1}};
    else if(path.endsWith('/urls/me')) data=[{id:'42',shortCode:'QRtest',shortUrl:`${base}/r/QRtest?utm_campaign=poster`,longUrl:'https://example.com/qr-test',isActive:true,createdAt:new Date().toISOString()}];
    else data=[];
    return route.fulfill({json:{success:true,data}});
  });
  const page=await context.newPage(),errors=[]; page.setDefaultTimeout(15000); page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`${base}/dashboard`);
  await page.getByRole('button',{name:'QR code for QRtest',exact:true}).click();
  await page.getByRole('heading',{name:'Customize QR Code',exact:true}).waitFor();
  const output=new URL('../../.artifacts/observability/qr-qa/',import.meta.url); await fs.mkdir(output,{recursive:true});
  async function decodeDownload(name) {
    const download=page.waitForEvent('download'); await page.getByRole('button',{name:'Download PNG',exact:true}).click();
    const file=fileURLToPath(new URL(name,output)); await(await download).saveAs(file);
    const png=PNG.sync.read(await fs.readFile(file)); const qr=jsQR(new Uint8ClampedArray(png.data),png.width,png.height);
    assert.ok(qr,'Exported PNG must be decodable');
    const url=new URL(qr.data); assert.equal(url.pathname,'/r/QRtest'); assert.equal(url.searchParams.get('src'),'qr'); assert.equal(url.searchParams.get('utm_campaign'),'poster');
    assert.equal(url.searchParams.getAll('src').length,1);
  }
  await decodeDownload('first-render.png');
  await page.getByRole('button',{name:'Preset Ocean Teal',exact:true}).click();
  await decodeDownload('styled.png');
  await page.getByRole('button',{name:'Close Editor',exact:true}).click();
  await page.getByRole('button',{name:'QR code for QRtest',exact:true}).click();
  await decodeDownload('reopened.png');
  assert.deepEqual(errors,[]);
  console.log('PASS: decoded actual initial, styled and reopened QR PNG exports; each retains one QR marker and campaign parameters.');
} finally {await browser?.close();await vite.close();}
