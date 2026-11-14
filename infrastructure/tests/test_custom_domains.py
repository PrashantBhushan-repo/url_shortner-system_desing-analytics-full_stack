import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('custom_domains', ROOT / 'scripts' / 'custom-domains.py')
domains = importlib.util.module_from_spec(spec)
spec.loader.exec_module(domains)


class CustomDomains(unittest.TestCase):
    def test_pending_domain_gets_only_acme_http_until_certificate_exists(self):
        with tempfile.TemporaryDirectory() as folder:
            manifest = [{'id': '5', 'domain': 'go.brand.com'}]
            pending = domains.render(manifest, 'pburls.online', folder)
            self.assertIn('server_name go.brand.com;', pending)
            self.assertIn('/.well-known/acme-challenge/', pending)
            self.assertNotIn('listen 443', pending)
            self.assertIn('return 503', pending)
            live = pathlib.Path(folder) / 'live' / 'pburls-domain-5'
            live.mkdir(parents=True)
            (live / 'fullchain.pem').write_text('test')
            (live / 'privkey.pem').write_text('test')
            ready = domains.render(manifest, 'pburls.online', folder)
            self.assertIn('listen 443 ssl;', ready)
            self.assertIn('location /r/', ready)
            self.assertIn('proxy_set_header Host $host;', ready)
            self.assertIn('proxy_set_header X-Forwarded-Host $host;', ready)
            self.assertIn('location / { return 404; }', ready)

    def test_manifest_cannot_inject_nginx_or_certificate_paths(self):
        for host in ['go.brand.com;include /secret;', '*.brand.com', 'go.brand.com\nserver{}', 'go..brand.com']:
            with self.assertRaises(ValueError):
                domains.render([{'id': '5', 'domain': host}], 'pburls.online', '/tmp')
        for identity in ['../5', '-1', '5;rm']:
            with self.assertRaises(ValueError):
                domains.render([{'id': identity, 'domain': 'go.brand.com'}], 'pburls.online', '/tmp')
        with self.assertRaises(ValueError):
            domains.render([{'id': '5', 'domain': 'pburls.online'}], 'pburls.online', '/tmp')

    def test_removed_domains_are_absent_and_renewal_is_isolated(self):
        self.assertEqual(domains.render([], 'pburls.online', '/tmp'), '')
        renewal = (ROOT / 'scripts' / 'renew-tls.sh').read_text()
        self.assertIn('--cert-name "$DOMAIN"', renewal)
        sync = (ROOT / 'scripts' / 'sync-custom-domains.sh').read_text()
        self.assertIn('nginx -t', sync)
        self.assertIn('flock', sync)
        self.assertIn('status "$identity" ready', sync)
