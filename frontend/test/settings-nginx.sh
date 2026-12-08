#!/bin/sh
# Run in the frontend runtime image with the frontend folder mounted at /fixtures (read-only).
set -eu
cp /fixtures/nginx-http.conf /etc/nginx/conf.d/00-pburls.conf
cp /fixtures/nginx-limits.conf /etc/nginx/conf.d/01-pburls-limits.conf
cp /fixtures/nginx-security.conf /etc/nginx/snippets/pburls-security.conf
cp /fixtures/nginx-routes.conf /etc/nginx/snippets/pburls-routes.conf
cp /fixtures/nginx-redirect-limit.conf /etc/nginx/snippets/pburls-redirect-limit.conf
cp /fixtures/nginx.conf /etc/nginx/conf.d/default.conf
nginx -t
nginx
trap 'nginx -s quit' EXIT
for path in /settings /settings/profile '/settings/api-keys?tab=legacy' /profile; do
    response=$(wget -S -O /dev/null "http://127.0.0.1$path" 2>&1)
    case "$response" in
        *'X-Robots-Tag: noindex, nofollow'*) ;;
        *) echo "Missing private-page indexing header: $path" >&2;exit 1 ;;
    esac
    case "$response" in
        *'X-Content-Type-Options: nosniff'*) ;;
        *) echo "Missing existing security header: $path" >&2;exit 1 ;;
    esac
done
for path in / /pricing /help /profile-other /settings-public; do
    response=$(wget -S -O /dev/null "http://127.0.0.1$path" 2>&1)
    case "$response" in
        *'X-Robots-Tag:'*) echo "Unexpected private-page indexing header: $path" >&2;exit 1 ;;
    esac
done
# Redirect limit (C20): 100 at once are allowed (burst), then 429 from Nginx before the backend is asked.
limited=0
i=0
while [ $i -lt 110 ]; do
    # No backend runs here: allowed requests get 502 from Nginx, limited ones 429.
    status=$(wget -S -O /dev/null http://127.0.0.1/r/LimitTest1 2>&1 | grep -o 'HTTP/1\.[01] [0-9][0-9][0-9]' | head -n 1 | cut -d' ' -f2 || true)
    [ "$status" = 429 ] && limited=$((limited + 1))
    i=$((i + 1))
done
[ "$limited" -ge 1 ] || { echo "Redirect rate limit did not answer 429 after 110 requests" >&2; exit 1; }
[ "$limited" -le 10 ] || { echo "Redirect rate limit answered 429 too early ($limited of 110)" >&2; exit 1; }
echo 'PASS: Nginx returns noindex for settings/legacy profile URLs, preserves security headers and leaves public routes unaffected; /r/ is rate limited per client.'
