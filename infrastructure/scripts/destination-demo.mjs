import http from 'node:http';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {resolve} from 'node:path';

const asset = name => readFileSync(new URL(`../destination-demo/${name}`, import.meta.url), 'utf8');
const pages = {
  '/': {title:'A place to start',label:'Home',section:'home_intro',content:'Explore a small example website, then follow the feature and pricing pages. This demo makes no purchase and collects no form information.'},
  '/features': {title:'Explore the features',label:'Features',section:'feature_cards',content:'Scroll through this page and interact with the cards. The same destination tracker recognises this new page within the attributed session.'},
  '/pricing': {title:'Try a sample goal',label:'Pricing',section:'pricing_plans',content:'The button below reports a demo goal after analytics consent. It does not create an account, start a subscription, or charge money.'},
};

export async function startDestinationDemo({port=8080,platform='http://localhost:5000'}={}) {
  const target=new URL(platform);
  if(!['localhost','127.0.0.1'].includes(target.hostname)||!['http:','https:'].includes(target.protocol)||target.username||target.password||target.pathname!=='/'||target.search||target.hash)throw Error('Use a local backend origin, for example http://localhost:5000');
  const server=http.createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self' ${target.origin}; connect-src ${target.origin}; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{Allow:'GET, HEAD'}).end();return;}
    const path=new URL(req.url,'http://localhost').pathname;
    if(path==='/demo.js'||path==='/demo.css'){
      res.setHeader('Content-Type',path.endsWith('.js')?'application/javascript; charset=utf-8':'text/css; charset=utf-8');
      res.end(req.method==='HEAD'?'':asset(path.slice(1)));return;
    }
    const page=pages[path];if(!page){res.writeHead(404).end('Page not found');return;}
    res.setHeader('Content-Type','text/html; charset=utf-8');
    const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${page.label} · PBUrls destination demo</title><link rel="stylesheet" href="/demo.css"><script defer src="/demo.js"></script></head>
<body data-platform="${target.origin}"><header><a class="brand" href="/">Destination demo</a><nav aria-label="Main navigation">${Object.entries(pages).map(([href,item])=>`<a href="${href}" ${href===path?'aria-current="page"':''}>${item.label}</a>`).join('')}</nav></header>
<main><p class="eyebrow">Local test website · No extra container</p><section data-pb-section="${page.section}"><h1>${page.title}</h1><p>${page.content}</p></section>
<aside aria-labelledby="consent-title"><h2 id="consent-title">Choose analytics for this demo</h2><p>Optional measurement sends this page's path, estimated active time, scroll depth, named section activity and demo goals to your local PBUrls backend. No form values are collected. Your choice lasts for this tab.</p><div class="actions"><button id="allow">Allow analytics</button><button id="decline" class="secondary">Continue without analytics</button><button id="stop" class="secondary" hidden>Stop analytics</button></div><p id="tracking-status" role="status">No destination measurements have started.</p></aside>
<section data-pb-section="${page.section}_details" class="details"><h2>Try it step by step</h2><ol><li>Create a PBUrls short link whose destination is this demo's Home page.</li><li>Enable destination tracking in that link's Analytics setup.</li><li>Open the short link, then choose whether to allow analytics here.</li><li>Interact for 15–20 seconds, scroll, and visit another page.</li><li>Return to PBUrls Analytics to inspect received measurements.</li></ol><p>Opening the demo directly without a valid short-link attribution session does not create an attributed visit. Localhost locations do not represent a real geographic location.</p></section>
<section data-pb-section="${page.section}_action"><h2>A harmless practice action</h2><p>Try a client-reported goal. This is a test signal, not verified signup or revenue.</p><button id="goal">Try demo signup</button><p id="goal-status" role="status"></p></section></main><footer>Keep personal information out of tracking labels and page paths. Active time is an estimate, and browser privacy preferences are respected.</footer></body></html>`;
    res.end(req.method==='HEAD'?'':html);
  });
  server.listen(port,'127.0.0.1');await once(server,'listening');return server;
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  const options={};
  for(let i=2;i<process.argv.length;i+=2){const flag=process.argv[i],value=process.argv[i+1];if(flag==='--port'&&/^\d+$/.test(value||'')&&Number(value)>0&&Number(value)<65536)options.port=Number(value);else if(flag==='--platform'&&value)options.platform=value;else throw Error('Usage: node infrastructure/scripts/destination-demo.mjs [--port 8080] [--platform http://localhost:5000]');}
  const server=await startDestinationDemo(options);
  console.log(`Destination demo: http://localhost:${server.address().port}\nCreate a short link to that URL, enable destination tracking, then open the short link.\nConsent is optional; no provider account, API key or extra Docker container is needed.`);
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>process.exit(0)));
}
