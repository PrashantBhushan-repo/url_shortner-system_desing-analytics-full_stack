#!/bin/sh
# Run in the frontend runtime image with the frontend folder mounted at /fixtures (read-only).
set -eu
cp /fixtures/nginx-http.conf /etc/nginx/conf.d/00-pburls.conf
cp /fixtures/nginx-security.conf /etc/nginx/snippets/pburls-security.conf
cp /fixtures/nginx-routes.conf /etc/nginx/snippets/pburls-routes.conf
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
echo 'PASS: Nginx returns noindex for settings/legacy profile URLs, preserves security headers and leaves public routes unaffected.'
