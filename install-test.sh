#!/usr/bin/env bash
# Installs or updates the TEST copy of the Cop On Top portal at https://test.copontop.net
# It has its own code (branch cop-on-top-test), logins, cameras and video relay,
# so nothing done here touches the real portal at copontop.net.
# Run in the server console:
#   curl -fsSL https://raw.githubusercontent.com/pengledesign/pengledesign.github.io/cop-on-top-portal/install-test.sh | bash
set -euo pipefail
REPO=https://github.com/pengledesign/pengledesign.github.io.git
BRANCH=cop-on-top-test
APP=/opt/cop-on-top-test
DATA=/var/lib/cop-on-top-test
G2R_DIR=/etc/go2rtc-test

if [ ! -x /usr/local/bin/go2rtc ] || ! id cotportal >/dev/null 2>&1; then
  echo "Run the regular install first, then this one."; exit 1
fi

echo "==> Tools"
command -v ffmpeg >/dev/null 2>&1 || { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null; }
echo "    ffmpeg $(ffmpeg -version 2>/dev/null | head -1 | cut -d' ' -f3)"

echo "==> Getting the test portal code"
if [ -d "$APP/.git" ]; then
  git -C "$APP" fetch -q --depth 1 origin "$BRANCH" && git -C "$APP" reset -q --hard FETCH_HEAD
else
  rm -rf "$APP" && git clone -q --depth 1 -b "$BRANCH" "$REPO" "$APP"
fi
echo "    $(git -C "$APP" log --oneline -1)"

echo "==> Folders and video relay settings"
mkdir -p "$DATA" "$G2R_DIR"
cat > "$G2R_DIR/go2rtc.yaml" <<'CFG'
api:
  listen: "127.0.0.1:1985"
rtsp:
  listen: ""
webrtc:
  listen: ""
srtp:
  listen: ""
CFG
chown -R cotportal:cotportal "$DATA" "$G2R_DIR"
chmod 700 "$DATA" "$G2R_DIR"

cat > /etc/systemd/system/go2rtc-test.service <<UNIT
[Unit]
Description=go2rtc video relay (Cop On Top TEST)
After=network-online.target
Wants=network-online.target

[Service]
User=cotportal
ExecStart=/usr/local/bin/go2rtc -config $G2R_DIR/go2rtc.yaml
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/cop-portal-test.service <<UNIT
[Unit]
Description=Cop On Top client portal (TEST)
After=network-online.target go2rtc-test.service
Wants=network-online.target

[Service]
User=cotportal
WorkingDirectory=$APP/portal
Environment=COT_DATA=$DATA
Environment=COT_PORT=3001
Environment=COT_G2R_PORT=1985
Environment="COT_BANNER=Test portal · not the real one"
EnvironmentFile=-/etc/cop-on-top/ai.env
ExecStart=/usr/bin/node $APP/portal/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

echo "==> Web address"
mkdir -p /etc/caddy/sites
cat > /etc/caddy/sites/test.caddy <<'SITE'
test.copontop.net {
	encode gzip
	@portal path /portal /portal/* /api/*
	handle @portal {
		reverse_proxy 127.0.0.1:3001
	}
	handle /img/* {
		root * /var/www/cop-on-top
		file_server
	}
	handle {
		redir /portal/ 302
	}
}
SITE

grep -q "import /etc/caddy/sites/" /etc/caddy/Caddyfile || printf '\n# Extra sites (for example the test portal) live here.\nimport /etc/caddy/sites/*.caddy\n' >> /etc/caddy/Caddyfile

echo "==> Starting test services"
systemctl daemon-reload
systemctl enable go2rtc-test cop-portal-test >/dev/null 2>&1
systemctl restart go2rtc-test
sleep 1
systemctl restart cop-portal-test
systemctl reload caddy || systemctl restart caddy
sleep 2

if systemctl is-active --quiet cop-portal-test && systemctl is-active --quiet go2rtc-test; then
  echo
  echo "TEST PORTAL READY: https://test.copontop.net"
  if [ -f "$DATA/setup-code.txt" ]; then
    echo "  First time? Open https://test.copontop.net/portal/setup"
    echo "  SETUP CODE: $(cat "$DATA/setup-code.txt")"
  fi
else
  echo "Something didn't start:"
  systemctl --no-pager status cop-portal-test go2rtc-test | tail -30
fi
