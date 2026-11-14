#!/usr/bin/env bash
set -Eeuo pipefail
cat > /etc/systemd/system/pburls.service <<'EOF'
[Unit]
Description=PBUrls containers
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target
RequiresMountsFor=/srv/pburls-data
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/bash /opt/pburls/current/infrastructure/scripts/start.sh
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/pburls-renew.service <<'EOF'
[Unit]
Description=Renew PBUrls HTTPS certificate
Requires=docker.service
After=docker.service
RequiresMountsFor=/srv/pburls-data
[Service]
Type=oneshot
ExecStart=/bin/bash /opt/pburls/current/infrastructure/scripts/renew-tls.sh
EOF
cat > /etc/systemd/system/pburls-renew.timer <<'EOF'
[Unit]
Description=Check PBUrls certificate twice daily
[Timer]
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=3600
Persistent=true
[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/pburls-domains.service <<'EOF'
[Unit]
Description=Verify customer domains and provision HTTPS
Requires=docker.service
After=docker.service
RequiresMountsFor=/srv/pburls-data
[Service]
Type=oneshot
TimeoutStartSec=45min
ExecStart=/bin/bash /opt/pburls/current/infrastructure/scripts/sync-custom-domains.sh
EOF
cat > /etc/systemd/system/pburls-domains.timer <<'EOF'
[Unit]
Description=Reconcile PBUrls custom domains every five minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true
[Install]
WantedBy=timers.target
EOF
install -d -m 0755 /etc/pburls
region=${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-southeast-2}}
prefix=${PARAMETER_PREFIX:-/pburls/production}
[[ $region =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ && $prefix =~ ^/[A-Za-z0-9_/-]+$ ]] || { echo 'Invalid GeoIP updater region or parameter prefix'; exit 1; }
# Non-secret context survives the deployment's SSM shell for future timer runs.
printf 'AWS_REGION=%s\nPARAMETER_PREFIX=%s\n' "$region" "$prefix" > /etc/pburls/geoip-update.env
chmod 0644 /etc/pburls/geoip-update.env
cat > /etc/systemd/system/pburls-geoip-update.service <<'EOF'
[Unit]
Description=Refresh PBUrls GeoLite2 City database safely
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target
RequiresMountsFor=/srv/pburls-data
[Service]
Type=oneshot
EnvironmentFile=/etc/pburls/geoip-update.env
TimeoutStartSec=20min
UMask=0077
ExecStart=/bin/bash /opt/pburls/current/infrastructure/scripts/update-geoip.sh
EOF
cat > /etc/systemd/system/pburls-geoip-update.timer <<'EOF'
[Unit]
Description=Refresh PBUrls GeoIP weekly
[Timer]
OnCalendar=Mon *-*-* 03:15:00 UTC
RandomizedDelaySec=30min
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable pburls.service
systemctl enable --now pburls-renew.timer
systemctl enable --now pburls-domains.timer
systemctl enable --now pburls-geoip-update.timer
