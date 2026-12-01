#!/usr/bin/env bash
# Installs Juice on a Raspberry Pi from this repo checkout. Run with sudo
# from anywhere; safe to run again after a `git pull` to update.
#
# Before this: the HAT's overlay is in config.txt and can0 exists (see
# README.md in this folder), uv is installed for your user, and the
# dashboard is built (apps/juice/dist).
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi
RUN_AS=${SUDO_USER:-}
if [[ -z "$RUN_AS" || "$RUN_AS" == root ]]; then
  echo "Run with sudo from your normal user, not as root: Juice runs as that user." >&2
  exit 1
fi

HERE=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$HERE/.." && pwd)
SERVICE_DIR="$APP/service"

if [[ ! -f "$APP/dist/index.html" ]]; then
  echo "The dashboard isn't built. From the repo root: npm ci && npm run build:juice" >&2
  echo "(or build it on another computer and copy apps/juice/dist here)." >&2
  exit 1
fi

echo "== Python environment"
sudo -u "$RUN_AS" -H bash -lc "cd '$SERVICE_DIR' && uv sync --frozen --no-dev"

echo "== Config"
mkdir -p /etc/juice
if [[ ! -f /etc/juice/juice.toml ]]; then
  cp "$SERVICE_DIR/juice.example.toml" /etc/juice/juice.toml
  echo "Wrote /etc/juice/juice.toml: check expected_oscillator_hz against your HAT's crystal."
else
  echo "Keeping the existing /etc/juice/juice.toml"
fi

echo "== Services"
install -m 0644 "$HERE/juice-can.service" /etc/systemd/system/juice-can.service
sed -e "s|@USER@|$RUN_AS|g" -e "s|@SERVICE_DIR@|$SERVICE_DIR|g" "$HERE/juice.service.in" > /etc/systemd/system/juice.service
systemctl daemon-reload
systemctl enable --now juice-can.service juice.service
systemctl restart juice.service

echo
echo "Juice is running: http://$(hostname).local:8973 (logs: journalctl -u juice -f)"
