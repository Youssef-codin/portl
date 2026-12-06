#!/usr/bin/env bash
# Creates identity's topic, the broker users and their ACLs. Safe to run again: it also resets passwords.
# rpk reads the admin login from RPK_USER and RPK_PASS, and the broker from RPK_BROKERS and RPK_ADMIN_HOSTS.
set -euo pipefail

TOPIC=identity.user-events
# Kept as long as sent rows stay in the outbox, so either can be used to replay.
RETENTION_MS=$((7 * 24 * 60 * 60 * 1000))

upsert_user() {
    local name=$1 password=$2
    if rpk security user list | grep -qx "$name"; then
        rpk security user update "$name" --new-password "$password" --mechanism SCRAM-SHA-256 >/dev/null
    else
        rpk security user create "$name" --new-password "$password" --mechanism SCRAM-SHA-256 >/dev/null
    fi
    echo "user $name"
}

if ! rpk topic describe "$TOPIC" >/dev/null 2>&1; then
    rpk topic create "$TOPIC" --partitions 3 --topic-config "retention.ms=$RETENTION_MS"
fi

# Only the relay may write identity's events.
upsert_user identity "${REDPANDA_IDENTITY_PASSWORD:?}"
rpk security acl create --allow-principal User:identity --operation write,describe --topic "$TOPIC" >/dev/null

# A product subscribes by having a password set. It may read the topic, as its own consumer group only.
for product in topr blndr stub; do
    var="REDPANDA_${product^^}_PASSWORD"
    [ -n "${!var:-}" ] || continue
    upsert_user "$product" "${!var}"
    rpk security acl create --allow-principal "User:$product" --operation read,describe --topic "$TOPIC" >/dev/null
    rpk security acl create --allow-principal "User:$product" --operation read,describe --group "$product" >/dev/null
done
