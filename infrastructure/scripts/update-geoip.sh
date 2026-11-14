#!/usr/bin/env bash
set -Eeuo pipefail
# shellcheck source=common.sh
source /opt/pburls/current/infrastructure/scripts/common.sh
# Serialize with deployments, certificate/domain maintenance and other updates.
exec 9>/run/lock/pburls-deploy.lock
flock -w 900 9
load_release /opt/pburls/current
require_data_disk
install -d -m 0755 /srv/pburls-data/geoip
work=$(mktemp -d /srv/pburls-data/geoip/.update.XXXXXX)
chmod 0755 "$work"
trap 'rm -f -- "$work/GeoLite2-City.mmdb" "$work/download.tar.gz" "$work/previous.mmdb"; rmdir -- "$work"' EXIT
parameter="${PARAMETER_PREFIX:-/pburls/production}/maxmind-credentials"
aws ssm get-parameter --name "$parameter" --with-decryption --output json \
  | python3 "$RELEASE_DIR/infrastructure/scripts/download-geoip.py" "$work"
candidate="$work/GeoLite2-City.mmdb"
target=/srv/pburls-data/geoip/GeoLite2-City.mmdb
dc run --rm --no-deps -T worker node scripts/validate-geodb.mjs \
  "/var/lib/pburls-geoip/${work##*/}/GeoLite2-City.mmdb"
if [[ -f $target ]] && cmp -s "$candidate" "$target"; then
  echo 'GeoIP database already current; worker not restarted.'
  exit 0
fi
had_previous=false
if [[ -f $target ]]; then cp -p "$target" "$work/previous.mmdb"; had_previous=true; fi
# The candidate and target share a filesystem: rename publishes the complete file.
mv -f "$candidate" "$target"
if ! dc up -d --no-build --pull never --no-deps --force-recreate --wait --wait-timeout 180 worker; then
  if [[ $had_previous == true ]]; then mv -f "$work/previous.mmdb" "$target"; else rm -f -- "$target"; fi
  echo 'Worker reload failed; previous database restored. Retrying worker with previous configuration.'
  dc up -d --no-build --pull never --no-deps --force-recreate --wait --wait-timeout 180 worker || true
  exit 1
fi
date -u +%FT%TZ > /srv/pburls-data/geoip/last-successful-update
echo 'GeoIP updated and worker healthy. Historical click locations are unchanged.'
