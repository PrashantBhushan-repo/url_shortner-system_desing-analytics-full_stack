import assert from 'node:assert/strict';
import { test } from 'node:test';
import { domainName, verifyDnsOwnership, verifyDnsRouting, isDomainReady, domainResponse, assertRedirectDomain, DOMAIN_PROOF } from '../src/services/customDomain.service.js';

test('hostnames reject paths, ports, wildcards, IPs, private names and canonical hostname', () => {
  assert.equal(domainName(' GO.Brand.com. '), 'go.brand.com');
  assert.equal(domainName('bücher.de'), 'xn--bcher-kva.de');
  for (const name of ['https://brand.com', 'brand.com/r/test', '*.brand.com', 'brand.com:443', '127.0.0.1', 'localhost', 'host.local', '-bad.com', 'a..com', 'a.com;return 200', 'a.com\nserver{}']) assert.throws(() => domainName(name), error => error.statusCode === 400);
  assert.throws(() => domainName('pburls.online','pburls.online'));
});
test('TXT proof must match exact token at dedicated challenge name, including split TXT chunks', async () => {
  let asked;
  await verifyDnsOwnership('go.brand.com','pburls-verification=token',{resolveTxt:async name => { asked=name; return [['pburls-verification=','token']]; }});
  assert.equal(asked,'_pburls-challenge.go.brand.com');
  await assert.rejects(verifyDnsOwnership('go.brand.com','token',{resolveTxt:async()=>[['wrong-token']]}));
  await assert.rejects(verifyDnsOwnership('go.brand.com','token',{resolveTxt:async()=>{throw new Error('ENODATA');}}));
});
test('routing accepts gateway addresses only and rejects wrong IPv4, stray AAAA and DNS failure', async () => {
  const missing=()=>Promise.reject(Object.assign(new Error(),{code:'ENODATA'}));
  await verifyDnsRouting('go.brand.com','pburls.online',{resolve4:async()=>['52.65.189.62'],resolve6:missing});
  await assert.rejects(verifyDnsRouting('go.brand.com','pburls.online',{resolve4:async name=>name==='pburls.online'?['52.65.189.62']:['8.8.8.8'],resolve6:missing}));
  await assert.rejects(verifyDnsRouting('go.brand.com','pburls.online',{resolve4:async()=>['52.65.189.62'],resolve6:async name=>name==='pburls.online'?[]:['2606:4700:4700::1111']}));
  await assert.rejects(verifyDnsRouting('go.brand.com','pburls.online',{resolve4:async()=>{throw Object.assign(new Error(),{code:'ETIMEOUT'});},resolve6:missing}));
});
test('legacy simulated verification and DNS-only success cannot activate HTTPS', () => {
  assert.equal(isDomainReady({verified:true,tls_ready:true}),false);
  assert.equal(isDomainReady({verified:true,verification_method:DOMAIN_PROOF,tls_ready:false}),false);
  const active={id:5n,domain:'go.brand.com',verified:true,verification_method:DOMAIN_PROOF,tls_ready:true,verification_token:'proof'};
  const response=domainResponse(active,'pburls.online');
  assert.equal(response.ready,true);assert.equal(response.status,'active');assert.equal(response.dns.txtName,'_pburls-challenge.go.brand.com');
  assert.doesNotThrow(()=>JSON.stringify(response));
});
test('custom-host redirects enforce domain-to-link association and readiness', async () => {
  const db={customDomain:{findUnique:async()=>({id:5n,verified:true,verification_method:DOMAIN_PROOF,tls_ready:true})}};
  await assertRedirectDomain(db,'go.brand.com','5','pburls.online');
  await assert.rejects(assertRedirectDomain(db,'go.brand.com','6','pburls.online'),error=>error.statusCode===404);
  await assert.rejects(assertRedirectDomain({customDomain:{findUnique:async()=>null}},'unclaimed.brand.com','5','pburls.online'));
  await assertRedirectDomain({},'pburls.online',null,'pburls.online');
});
