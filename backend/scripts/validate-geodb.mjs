import { Reader } from '@maxmind/geoip2-node';

try {
  const reader = await Reader.open(process.argv[2]);
  for (const ip of ['8.8.8.8', '49.36.0.1', '2606:4700:4700::1111']) {
    try { reader.city(ip); } catch (error) {
      // A missing address is valid; malformed data or a wrong database type isn't.
      if (error.name !== 'AddressNotFoundError') throw error;
    }
  }
  console.log('City database parsed and lookup validation passed.');
} catch {
  console.error('City database validation failed; refusing to install candidate.');
  process.exitCode = 1;
}
