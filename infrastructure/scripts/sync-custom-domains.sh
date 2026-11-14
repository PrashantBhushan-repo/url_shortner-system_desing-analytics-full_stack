#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=common.sh
source /opt/pburls/current/infrastructure/scripts/common.sh
exec 9>/run/lock/pburls-deploy.lock
flock -w 900 9
load_release /opt/pburls/current
require_data_disk
work=$(mktemp -d /run/pburls-domains.XXXXXX)
trap 'rm -f -- "$work/manifest.json" "$work/previous.conf"; rmdir -- "$work"' EXIT
target=/srv/pburls-data/nginx/domains/managed.conf
install -d -m 0755 /srv/pburls-data/nginx/domains
dc exec -T backend node scripts/custom-domains.mjs list > "$work/manifest.json"

apply_config() {
  if [[ -f $target ]]; then cp "$target" "$work/previous.conf"; else : > "$work/previous.conf"; fi
  python3 "$RELEASE_DIR/infrastructure/scripts/custom-domains.py" "$work/manifest.json" "$target" "$DOMAIN" /srv/pburls-data/certificates
  if ! dc exec -T frontend nginx -t; then
    cp "$work/previous.conf" "$target"
    return 1
  fi
  if ! dc exec -T frontend nginx -s reload; then
    cp "$work/previous.conf" "$target"
    return 1
  fi
}

# Enable HTTP-01 challenges before requesting any customer certificate.
apply_config
mapfile -t records < <(python3 -c 'import json,sys; [print(d["id"]+" "+d["domain"]+" "+str(d.get("retryCertificate",True)).lower()) for d in json.load(open(sys.argv[1]))]' "$work/manifest.json")
ready=()
issued=0
for record in "${records[@]}"; do
  read -r identity hostname retry_certificate <<< "$record"
  certificate="/srv/pburls-data/certificates/live/pburls-domain-$identity/fullchain.pem"
  private_key="/srv/pburls-data/certificates/live/pburls-domain-$identity/privkey.pem"
  if [[ -s $certificate && -s $private_key ]] && openssl x509 -checkend 1814400 -noout -in "$certificate" >/dev/null 2>&1; then
    ready+=("$identity")
  elif [[ $retry_certificate == false && -s $private_key ]] && openssl x509 -checkend 0 -noout -in "$certificate" >/dev/null 2>&1; then
    # Keep serving a valid certificate without clearing the renewal retry delay.
    continue
  elif [[ $issued -ge 5 ]]; then
    continue
  else
    issued=$((issued + 1))
    if timeout 180s docker compose --project-name pburls --env-file "$RUNTIME_ENV" --env-file "$RELEASE_DIR/release.env" \
    -f "$RELEASE_DIR/infrastructure/compose.production.yml" run --rm --no-deps certbot certonly \
    --non-interactive --agree-tos --no-eff-email --webroot --webroot-path /var/www/acme \
    --cert-name "pburls-domain-$identity" -d "$hostname" --email "$LETSENCRYPT_EMAIL" --keep-until-expiring; then
    ready+=("$identity")
    else
      if [[ -s $private_key ]] && openssl x509 -checkend 0 -noout -in "$certificate" >/dev/null 2>&1; then
        dc exec -T backend node scripts/custom-domains.mjs status "$identity" renewal-failed
      else
        dc exec -T backend node scripts/custom-domains.mjs status "$identity" failed
      fi
    fi
  fi
done
apply_config
for identity in "${ready[@]}"; do dc exec -T backend node scripts/custom-domains.mjs status "$identity" ready; done
