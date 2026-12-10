#!/usr/bin/env bash
set -euo pipefail
state=/var/lib/magnit-qr-bot
cd /opt/magnit-qr-bot
exec 8>/run/lock/magnit-qr-login.lock
flock -n 8 || { echo 'Окно входа уже запущено'; exit 1; }
systemctl stop magnit-qr-bot.service
trap 'if [[ -f "$state/config.json" ]]; then systemctl start magnit-qr-bot.service; fi' EXIT
runuser -u magnitqr -- env MAGNIT_BOT_STATE="$state" PLAYWRIGHT_BROWSERS_PATH=/opt/magnit-qr-bot/browsers \
  xvfb-run -a -s '-screen 0 1200x900x24 -nolisten tcp' /opt/magnit-qr-bot/vnc-login
