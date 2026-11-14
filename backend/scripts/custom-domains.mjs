import { config } from '../src/config/config.js';
import prisma from '../src/config/prismaClient.js';
import { DOMAIN_PROOF, domainName, verifyDnsOwnership, verifyDnsRouting } from '../src/services/customDomain.service.js';
import { hasFeature } from '../src/services/planLimitService.js';

const canonical = domainName(new URL(config.baseUrl).hostname);
const [command, rawId, state] = process.argv.slice(2);
try {
  if (command === 'list') {
    const domains = await prisma.customDomain.findMany({ where: { verified: true, verification_method: DOMAIN_PROOF }, take: 201, orderBy: { id: 'asc' } });
    if (domains.length > 200) throw new Error('Automatic custom-domain limit reached; increase capacity deliberately.');
    const allowed = [];
    for (const domain of domains) {
      try {
        const hostname = domainName(domain.domain, canonical);
        const owner = await prisma.user.findUnique({ where: { id: domain.user_id }, select: { status: true } });
        if (owner?.status !== 'ACTIVE' || !await hasFeature(domain.user_id, 'custom_domain_allowed')) throw new Error('The owning account needs active custom-domain access.');
        await verifyDnsOwnership(hostname, domain.verification_token);
        await verifyDnsRouting(hostname, canonical);
        const retryDelayed = Boolean(domain.tls_error && domain.tls_checked_at && Date.now() - domain.tls_checked_at.getTime() < 3600000);
        if (!domain.tls_ready && retryDelayed) continue;
        allowed.push({ id: String(domain.id), domain: hostname, retryCertificate: !retryDelayed });
      } catch (error) {
        await prisma.customDomain.update({ where: { id: domain.id }, data: { tls_ready: false, tls_error: error.statusCode ? error.message : 'The owning account needs active custom-domain access.' } });
      }
    }
    console.log(JSON.stringify(allowed));
  } else if (command === 'status' && /^[1-9]\d*$/.test(rawId || '') && ['ready', 'failed', 'renewal-failed'].includes(state)) {
    await prisma.customDomain.update({ where: { id: BigInt(rawId) }, data: { tls_ready: state !== 'failed', tls_checked_at: new Date(), tls_error: state === 'ready' ? null : state === 'renewal-failed' ? 'Certificate renewal failed; the existing certificate is still valid. Check routing DNS, port 80 and CAA settings. Renewal will retry after one hour.' : 'HTTPS setup failed. Check routing DNS, DNS-only mode, port 80 and CAA settings. Automatic retry is delayed for one hour.' } });
  } else throw new Error('Usage: custom-domains.mjs list | status ID ready|failed|renewal-failed');
} finally { await prisma.$disconnect(); }
