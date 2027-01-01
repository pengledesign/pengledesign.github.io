#!/usr/bin/env bash
# Connects AI search (find "a guy in a red shirt" in recordings) to Claude.
# Run in the server console:
#   curl -fsSL https://raw.githubusercontent.com/pengledesign/pengledesign.github.io/cop-on-top-portal/set-ai.sh -o /tmp/sa.sh && bash /tmp/sa.sh
set -e
echo "Paste the Anthropic API key (starts with sk-ant-). It won't show on screen:"
read -rs KEY </dev/tty
echo
case "$KEY" in sk-ant-*) ;; *) echo "That doesn't look like an Anthropic key (should start with sk-ant-). Nothing changed."; exit 1;; esac
mkdir -p /etc/cop-on-top && chmod 700 /etc/cop-on-top
umask 077
cat > /etc/cop-on-top/ai.env <<CFG
ANTHROPIC_API_KEY=$KEY
CFG
for s in cop-portal-test cop-portal; do
  if systemctl cat "$s" >/dev/null 2>&1 && systemctl cat "$s" | grep -q ai.env; then systemctl restart "$s"; fi
done
sleep 2
systemctl is-active --quiet cop-portal-test && echo "AI SEARCH CONNECTED (test portal)." || { echo "Test portal didn't restart:"; systemctl --no-pager status cop-portal-test | tail -15; }
