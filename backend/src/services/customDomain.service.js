import { Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { AppError } from '../utils/AppError.js';

export const DOMAIN_PROOF = 'dns-txt-v1';
const resolver = new Resolver({ timeout: 3000, tries: 2 });
export function domainName(value, canonical = '') {
  if (typeof value !== 'string' || /[\s/:@*?#\\]/.test(value.trim())) throw new AppError('Enter a hostname only, for example go.yourbrand.com', 400);
  const host = domainToASCII(value.trim().replace(/\.$/, '')).toLowerCase();
  if (!host || host.length > 253 || isIP(host) || !host.includes('.') || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/[a-z]/.test(host.split('.').at(-1)) || /\.(local|localhost|internal|test|invalid|example)$/.test(host)) throw new AppError('Enter a valid public domain or subdomain', 400);
  if (host === canonical.toLowerCase()) throw new AppError('This is already the platform domain; use the default domain option', 400);
  return host;
}
export const proofName = host => `_pburls-challenge.${host}`;
export const isDomainVerified = domain => Boolean(domain?.verified && domain.verification_method === DOMAIN_PROOF);
export const isDomainReady = domain => isDomainVerified(domain) && domain.tls_ready === true;

export async function verifyDnsOwnership(host, token, dns = resolver) {
  let records;
  try { records = await dns.resolveTxt(proofName(domainName(host))); }
  catch { throw new AppError('TXT lookup failed. Check the record name and allow DNS propagation, then retry.', 409); }
  if (!records.some(record => record.join('') === token)) throw new AppError('The required TXT verification token was not found. Copy the exact record shown below.', 409);
  return true;
}
export async function verifyDnsRouting(host, canonical, dns = resolver) {
  const addresses = async name => {
    const results = await Promise.allSettled([dns.resolve4(name), dns.resolve6(name)]);
    if (results.some(result => result.status === 'rejected' && !['ENODATA', 'ENOTFOUND'].includes(result.reason.code))) throw new AppError('DNS routing lookup is temporarily unavailable', 409);
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  };
  const [actual, expected] = await Promise.all([addresses(host), addresses(canonical)]);
  if (!actual.length || !expected.length || actual.some(ip => !expected.includes(ip))) throw new AppError('Point this hostname to the platform gateway. Remove A/AAAA records pointing elsewhere and use DNS-only mode during setup.', 409);
  return true;
}
export function domainResponse(domain, canonical) {
  const verified = isDomainVerified(domain), ready = isDomainReady(domain);
  return { id: String(domain.id), domain: domain.domain, verified, ready,
    verificationToken: domain.verification_token,
    status: ready ? 'active' : verified ? 'https_pending' : 'dns_pending',
    message: domain.tls_error || (ready ? 'HTTPS is ready.' : verified ? 'Ownership verified. HTTPS provisioning runs automatically on the production server.' : 'Add the TXT record, then verify ownership.'),
    dns: { txtName: proofName(domain.domain), txtValue: domain.verification_token, cnameName: domain.domain, cnameTarget: canonical },
  };
}

// Called for custom-host redirects only. A domain never serves another tenant's links.
export async function assertRedirectDomain(db, hostname, customDomainId, canonical) {
  hostname = String(hostname || '').toLowerCase();
  if (hostname === canonical || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) return;
  const domain = await db.customDomain.findUnique({ where: { domain: domainName(hostname) } });
  if (!isDomainReady(domain) || String(domain.id) !== String(customDomainId)) throw new AppError('Link not found on this domain', 404);
}
