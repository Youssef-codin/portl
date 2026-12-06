#!/usr/bin/env bash
# Makes the CA and certificate for Redpanda's public listener, once, in the redpanda_tls volume. AWS trusts the
# CA through a Secrets Manager secret, so the CA's key can stay here. Prints the CA certificate, which is public.
set -euo pipefail

HOST=${KAFKA_PUBLIC_HOST:?}
DIR=/etc/redpanda/tls
cd "$DIR"

if [ ! -f ca.crt ]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
        -subj "/CN=portl redpanda CA" -keyout ca.key -out ca.crt 2>/dev/null
    chmod 600 ca.key
fi

# Removing server.crt makes a new one, signed by the same CA.
if [ ! -f server.crt ]; then
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -subj "/CN=$HOST" -keyout server.key -out server.csr 2>/dev/null
    printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$HOST" > server.ext
    # 825 days: the longest a server certificate is commonly accepted for. docs/deploy.md says how to renew.
    openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 \
        -extfile server.ext -out server.crt 2>/dev/null
    rm server.csr server.ext
fi
# The broker runs as uid 101 and needs only the server's key. Outside the guard, so a rerun repairs an
# interrupted one.
chown 101:101 server.key server.crt ca.crt
chmod 600 server.key

if ! openssl x509 -in server.crt -noout -checkhost "$HOST" | grep -q 'does match'; then
    echo "server.crt is for another host than $HOST: remove it and run this again; keep the CA, which the products' mappings trust (docs/deploy.md)" >&2
    exit 1
fi
openssl x509 -in server.crt -noout -enddate >&2
cat ca.crt
