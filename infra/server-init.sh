#!/usr/bin/env bash
# The server's first boot, run by cloud-init. sst.config.ts sets TAILSCALE_AUTH_KEY above this line.
# Installs Docker and joins the tailnet; the repo and .env are set up by hand (docs/deploy.md).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# The reserved public address is attached only once the instance exists, and there is no other way out.
tries=0
until curl -sS -o /dev/null --max-time 5 https://download.docker.com/; do
    tries=$((tries + 1))
    if [ "$tries" -ge 60 ]; then
        echo "no internet after 5 minutes: is the reserved public IP attached?" >&2
        exit 1
    fi
    sleep 5
done

apt-get update
apt-get upgrade -y
apt-get install -y ca-certificates curl git

# Docker Engine from Docker's repository: https://docs.docker.com/engine/install/ubuntu/
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
cat > /etc/apt/sources.list.d/docker.sources <<SOURCES
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
SOURCES
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker ubuntu

curl -fsSL https://tailscale.com/install.sh | sh
tailscale up --auth-key="$TAILSCALE_AUTH_KEY" --hostname=portl
