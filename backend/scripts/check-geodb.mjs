import { isIP } from 'node:net';
import { locationDatabaseStatus, normalizeIpAddress, isPublicIpAddress, resolveGeoLocation } from '../src/utils/location.js';

const ip = normalizeIpAddress(process.argv[2] || '127.0.0.1');
if (!ip || !isIP(ip)) {
  console.error('Usage: npm run geodb:check -- <visitor-public-IP>');
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({
    ...await locationDatabaseStatus(),
    publicIp: isPublicIpAddress(ip),
    location: await resolveGeoLocation(ip),
    note: isPublicIpAddress(ip)
      ? 'Network-location estimate only. Missing city data is valid; VPNs and mobile routing affect accuracy.'
      : 'Local/private addresses have no geographic location. Test a deployed short link from a real external connection, or locally (TRUST_PROXY=loopback) simulate a visitor: curl -A "Mozilla/5.0" -H "X-Forwarded-For: 8.8.8.8" http://localhost:5000/r/<shortCode>',
  }, null, 2));
}
