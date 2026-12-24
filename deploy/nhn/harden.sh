#!/usr/bin/env bash
# Baseline hardening for the Ubuntu VM that runs self-hosted Supabase for DTSync.
# Run on the VM, as a sudo-capable non-root user:  sudo ./harden.sh [--swap-gb N]
#
# Idempotent: every step checks the current state first and reports what it changed.
# Holds no secrets and prints none. Never executed by the author of this file; read
# it before running and keep a second SSH session open while it runs.
#
# What it does NOT do: it does not make Docker-published ports safe. Docker writes
# its own packet-filter rules, so a container port published on the host (the API
# gateway on 8000, the pooler on 5432/6543) can stay reachable even when ufw denies
# it. The NHN Cloud security group is the real perimeter for those ports; see
# DOCS/NHN.md.
set -euo pipefail

SWAP_GB=4
while [ $# -gt 0 ]; do
  case "$1" in
    --swap-gb) SWAP_GB="${2:?--swap-gb needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$SWAP_GB" in ''|*[!0-9]*) echo "--swap-gb must be a whole number of GiB (0 to skip)" >&2; exit 2 ;; esac

if [ "$(id -u)" -ne 0 ]; then
  echo "run with sudo: sudo $0" >&2
  exit 1
fi
if [ ! -r /etc/os-release ] || ! grep -qi '^ID=ubuntu' /etc/os-release; then
  echo "this script expects Ubuntu; refusing to guess on another system" >&2
  exit 1
fi

changed=()
note() { changed+=("$1"); echo "changed: $1"; }

# --- SSH: keys only, no root login ---------------------------------------------
# Password login is turned off only when the account that will be used to come back
# already has a public key installed. Otherwise the VM would lock its owner out.
LOGIN_USER="${SUDO_USER:-}"
if [ -z "$LOGIN_USER" ] || [ "$LOGIN_USER" = "root" ]; then
  echo "refusing to change SSH settings: run this through sudo from your own account, not as root" >&2
  exit 1
fi
LOGIN_HOME="$(getent passwd "$LOGIN_USER" | cut -d: -f6)"
KEYS="$LOGIN_HOME/.ssh/authorized_keys"
if [ ! -s "$KEYS" ] || ! grep -qE '^(ssh-(ed25519|rsa)|ecdsa-sha2-|sk-)' "$KEYS"; then
  echo "refusing to disable password login: $KEYS has no public key for $LOGIN_USER" >&2
  exit 1
fi
DROPIN=/etc/ssh/sshd_config.d/60-dtsync.conf
WANT=$'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n'
if [ ! -f "$DROPIN" ] || [ "$(cat "$DROPIN")" != "${WANT%$'\n'}" ]; then
  printf '%s' "$WANT" > "$DROPIN"
  chmod 644 "$DROPIN"
  if ! sshd -t; then
    rm -f "$DROPIN"
    echo "sshd rejected the new settings; they were removed again" >&2
    exit 1
  fi
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
  note "SSH accepts keys only and refuses root ($DROPIN)"
fi

# --- Firewall: SSH, HTTP, HTTPS --------------------------------------------------
if ! command -v ufw >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw
  note "installed ufw"
fi
ufw_has() { ufw status | grep -qE "^$1(/tcp)?[[:space:]]+ALLOW"; }
for port in 22 80 443; do
  if ! ufw_has "$port"; then
    ufw allow "$port/tcp" >/dev/null
    note "ufw allows tcp/$port"
  fi
done
if ! ufw status verbose | grep -q 'Default: deny (incoming)'; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  note "ufw denies other incoming traffic by default"
fi
if ! ufw status | grep -q '^Status: active'; then
  ufw --force enable >/dev/null
  note "ufw enabled"
fi

# --- Security updates --------------------------------------------------------------
if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades
  note "installed unattended-upgrades"
fi
AUTO=/etc/apt/apt.conf.d/20auto-upgrades
AUTO_WANT=$'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";'
if [ ! -f "$AUTO" ] || [ "$(cat "$AUTO")" != "$AUTO_WANT" ]; then
  printf '%s\n' "$AUTO_WANT" > "$AUTO"
  note "automatic security updates enabled ($AUTO)"
fi

# --- Swap ---------------------------------------------------------------------------
# A 4 GB machine running the whole stack has little headroom; swap keeps a brief
# spike from ending in the kernel killing Postgres. It is not a substitute for RAM.
if [ "$SWAP_GB" -gt 0 ]; then
  if [ -n "$(swapon --noheadings --show=NAME 2>/dev/null)" ]; then
    : # some swap is already active; leave it alone
  elif [ -e /swapfile ]; then
    echo "note: /swapfile exists but is not active; not touching it"
  else
    fallocate -l "${SWAP_GB}G" /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    note "created and enabled ${SWAP_GB} GiB swap at /swapfile"
  fi
fi

if [ "${#changed[@]}" -eq 0 ]; then
  echo "nothing to change: already hardened"
else
  echo "done: ${#changed[@]} change(s). Before closing this session, open a NEW SSH session and confirm you can still log in."
fi
