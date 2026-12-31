#!/bin/bash
# Run Social Cortex on http://localhost:8080 (macOS, no sudo).
# Starts a private Apache and PHP-FPM as your user, now and at every login.
# The system Apache and its configuration are not touched.
#
#   deploy/install-local.sh              install or update
#   deploy/install-local.sh uninstall    stop and remove
#   PORT=8090 deploy/install-local.sh    use another port
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$HOME/.local/share/social-cortex"
AGENTS="$HOME/Library/LaunchAgents"
PORT="${PORT:-8080}"
DOMAIN="gui/$(id -u)"
LABELS=(local.social-cortex.php local.social-cortex.web)

stop() {
  for label in "${LABELS[@]}"; do
    launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
    # bootout returns before the job is gone
    while launchctl print "$DOMAIN/$label" >/dev/null 2>&1; do sleep 0.2; done
  done
}

if [[ "${1:-}" == "uninstall" ]]; then
  stop
  for label in "${LABELS[@]}"; do rm -f "$AGENTS/$label.plist"; done
  rm -rf "$STATE"
  echo "Removed."
  exit 0
fi

FPM="$(command -v php-fpm || true)"
[[ -n "$FPM" ]] || FPM="$(brew --prefix 2>/dev/null)/sbin/php-fpm"
[[ -x "$FPM" ]] || { echo "php-fpm not found. Install it with: brew install php" >&2; exit 1; }

stop
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null; then
  echo "Port $PORT is in use. Run again with PORT=<other port>." >&2
  exit 1
fi
mkdir -p "$STATE" "$AGENTS"

cat > "$STATE/php-fpm.conf" <<CONF
[global]
error_log = $STATE/php-fpm.log

[cortex]
listen = $STATE/php-fpm.sock
listen.mode = 0600
pm = ondemand
pm.max_children = 4
catch_workers_output = yes
CONF

{
  echo 'ServerRoot "/usr"'
  echo "Listen 127.0.0.1:$PORT"
  echo "Listen [::1]:$PORT"
  for m in mpm_event authz_core authz_host unixd log_config mime dir headers proxy proxy_fcgi; do
    echo "LoadModule ${m}_module libexec/apache2/mod_$m.so"
  done
  cat <<CONF
ServerName localhost
PidFile "$STATE/httpd.pid"
DefaultRuntimeDir "$STATE"
ErrorLog "$STATE/apache-error.log"
LogFormat "%h %t \"%r\" %>s %b" short
CustomLog "$STATE/apache-access.log" short
TypesConfig /private/etc/apache2/mime.types

Define CORTEX_ROOT "$ROOT"
Define CORTEX_FPM "proxy:unix:$STATE/php-fpm.sock|fcgi://localhost"

<Directory "$ROOT">
    Options -Indexes
    AllowOverride None
    Require all granted
</Directory>

Include "$ROOT/deploy/apache-site.conf"
CONF
} > "$STATE/httpd.conf"

/usr/sbin/httpd -t -f "$STATE/httpd.conf"
"$FPM" -t -y "$STATE/php-fpm.conf"

plist() { # label, log name, program arguments...
  local label=$1 log=$2; shift 2
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "<key>Label</key><string>$label</string>"
    echo '<key>ProgramArguments</key><array>'
    for arg in "$@"; do echo "<string>$arg</string>"; done
    echo '</array>'
    echo '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>'
    echo "<key>StandardErrorPath</key><string>$STATE/$log</string>"
    echo '</dict></plist>'
  } > "$AGENTS/$label.plist"
  launchctl bootstrap "$DOMAIN" "$AGENTS/$label.plist"
}

plist local.social-cortex.php php-fpm.log "$FPM" --nodaemonize --fpm-config "$STATE/php-fpm.conf"
plist local.social-cortex.web apache-error.log /usr/sbin/httpd -D FOREGROUND -f "$STATE/httpd.conf"

for _ in $(seq 1 25); do
  if curl -fs -o /dev/null "http://localhost:$PORT/"; then
    echo "Social Cortex is running at http://localhost:$PORT"
    echo "Logs and generated config: $STATE"
    exit 0
  fi
  sleep 0.2
done
echo "The server did not answer. Check the logs in $STATE." >&2
exit 1
