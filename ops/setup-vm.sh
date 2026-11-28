#!/usr/bin/env bash
set -euo pipefail
umask 027
[[ "$EUID" == 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
repo_url=https://github.com/IT-FarhanSheikh/salah-time-backend-service.git
apt-get update -qq
apt-get install -y --no-install-recommends git logrotate
(umask 022; /usr/local/bin/npm install --global pm2@7.1.2)
chmod 0755 /usr/local/lib/node_modules
chmod -R a+rX /usr/local/lib/node_modules/pm2
chmod 0755 /opt/nodeapp
install -d -o ubuntu -g ubuntu -m 0750 /opt/nodeapp/repo
install -d -o root -g nodeapp -m 0750 /opt/nodeapp/releases
install -d -o nodeapp -g nodeapp -m 0700 /opt/nodeapp/pm2 /opt/nodeapp/pm2/logs
install -d -o nodeapp -g nodeapp -m 0750 /opt/nodeapp/npm-cache
if [[ ! -d /opt/nodeapp/repo/.git ]]; then
  runuser -u ubuntu -- git clone "$repo_url" /opt/nodeapp/repo
fi
[[ "$(runuser -u ubuntu -- git -C /opt/nodeapp/repo remote get-url origin)" == "$repo_url" ]]
install -o root -g root -m 0755 /opt/nodeapp/repo/ops/deploy.sh /usr/local/bin/salah-time-deploy
cat > /usr/local/bin/salah-time-pm2 <<'SCRIPT'
#!/usr/bin/env bash
exec runuser -u nodeapp -- env PM2_HOME=/opt/nodeapp/pm2 /usr/local/bin/pm2 "$@"
SCRIPT
chmod 0755 /usr/local/bin/salah-time-pm2
cat > /etc/systemd/system/pm2-nodeapp.service <<'UNIT'
[Unit]
Description=PM2 runtime for Salah Time
Requires=mysql.service
After=mysql.service network-online.target
Wants=network-online.target
[Service]
Type=simple
User=nodeapp
Group=nodeapp
WorkingDirectory=/opt/nodeapp
Environment=PM2_HOME=/opt/nodeapp/pm2
Environment=PATH=/usr/local/bin:/usr/bin:/bin
EnvironmentFile=/etc/nodeapp.env
EnvironmentFile=/etc/nodeapp-aws.env
EnvironmentFile=/etc/nodeapp-api.env
ExecStart=/usr/local/bin/pm2-runtime start /opt/nodeapp/current/ecosystem.config.cjs
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/logrotate.d/salah-time <<'LOGROTATE'
/opt/nodeapp/pm2/logs/*.log /opt/nodeapp/pm2/pm2.log {
    daily
    rotate 7
    maxsize 10M
    compress
    missingok
    notifempty
    copytruncate
    su nodeapp nodeapp
}
LOGROTATE
systemctl daemon-reload
systemctl enable pm2-nodeapp
/usr/local/bin/salah-time-deploy "${1:-main}" "${2:-remote}"
/usr/local/bin/salah-time-pm2 status
