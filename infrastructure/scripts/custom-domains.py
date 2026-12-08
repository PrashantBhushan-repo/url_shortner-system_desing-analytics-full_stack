"""Render only strictly validated, DNS-checked hostname configurations."""
import json
import pathlib
import re
import sys


def hostname(value):
    if not isinstance(value, str) or len(value) > 253 or not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', value):
        raise ValueError('Invalid custom hostname')
    if '.' not in value or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in value.split('.')):
        raise ValueError('Invalid hostname labels')
    return value


def render(domains, canonical, cert_root):
    canonical = hostname(canonical)
    if not isinstance(domains, list) or len(domains) > 200:
        raise ValueError('Invalid custom domain manifest')
    result, seen = [], set()
    for item in domains:
        identity, host = str(item['id']), hostname(item['domain'])
        if not re.fullmatch(r'[1-9][0-9]*', identity) or host == canonical or host in seen:
            raise ValueError('Invalid domain identity or duplicate hostname')
        seen.add(host)
        cert_name = f'pburls-domain-{identity}'
        live = pathlib.Path(cert_root) / 'live' / cert_name
        ready = (live / 'fullchain.pem').is_file() and (live / 'privkey.pem').is_file()
        result.append(f'''server {{
    listen 80;
    server_name {host};
    location ^~ /.well-known/acme-challenge/ {{ root /var/www/acme; }}
    location / {{ {'return 308 https://' + host + '$request_uri;' if ready else 'return 503;'} }}
}}
''')
        if not ready:
            continue
        result.append(f'''server {{
    listen 443 ssl;
    http2 on;
    server_name {host};
    if ($host != "{host}") {{ return 444; }}
    ssl_certificate /etc/letsencrypt/live/{cert_name}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/{cert_name}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    include /etc/nginx/snippets/pburls-security.conf;
    location = / {{ return 302 https://{canonical}/; }}
    location /r/ {{
        include /etc/nginx/snippets/pburls-redirect-limit.conf;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 5s;
        proxy_read_timeout 30s;
        proxy_next_upstream off;
        proxy_pass http://pburls_api;
        add_header Cache-Control "no-store" always;
        include /etc/nginx/snippets/pburls-security.conf;
    }}
    location / {{ return 404; }}
}}
''')
    return '\n'.join(result)


if __name__ == '__main__':
    manifest, output, canonical, cert_root = sys.argv[1:]
    content = render(json.loads(pathlib.Path(manifest).read_text()), canonical, cert_root)
    target = pathlib.Path(output)
    temporary = target.with_suffix('.pending')
    temporary.write_text(content)
    temporary.chmod(0o644)
    temporary.replace(target)
