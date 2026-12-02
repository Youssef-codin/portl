#!/usr/bin/env bash
# Checks a running stack from outside, with the stub (which echoes requests) behind /pay.
# Usage: infra/smoke.sh https://api.example.com
# Creates one user, smoke-<time>@example.com, and opens topr for it. Needs curl and jq.
# CURL_INSECURE=1 accepts the self-signed certificate of a local stack.
set -euo pipefail

base=${1:?usage: infra/smoke.sh https://api.example.com}
base=${base%/}
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

curl_opts=(--silent --show-error --max-time 40)
[[ ${CURL_INSECURE:-} == 1 ]] && curl_opts+=(--insecure)

failed=0
# request <name> <expected status> <curl arguments...>; the body is left in $dir/body.
request() {
    local name=$1 expected=$2 status
    shift 2
    status=$(curl "${curl_opts[@]}" -o "$dir/body" -D "$dir/headers" -w '%{http_code}' "$@") || status=none
    if [[ $status == "$expected" ]]; then
        echo "ok    $name ($status)"
    else
        # The body is not printed: a sign-up or token response holds credentials.
        echo "FAIL  $name: expected $expected, got $status"
        failed=1
    fi
}
# check <name> <jq filter that must be true of the last body>
check() {
    if jq -e "$2" "$dir/body" >/dev/null 2>&1; then
        echo "ok    $1"
    else
        echo "FAIL  $1"
        failed=1
    fi
}

request "signing keys are published" 200 "$base/.well-known/jwks.json"
check "a key is listed" '.keys | length > 0'
request "the health check is not public" 404 "$base/healthz"
request "a product needs a token" 401 "$base/pay/smoke"

email="smoke-$(date +%s)@example.com"
# Passed in files, so that neither the password nor a token shows in the process list.
(umask 077 && printf '{"email":"%s","password":"%s","name":"smoke"}' \
    "$email" "$(od -An -N18 -tx1 /dev/urandom | tr -d ' \n')" >"$dir/user.json")
# The session is a cookie, and identity refuses a cookie POST without an Origin, as a browser would send.
origin=$(cut -d/ -f1-3 <<<"$base")
session=(-b "$dir/cookies" -H "Origin: $origin")
request "sign-up as $email" 200 -X POST "$base/auth/sign-up/email" -c "$dir/cookies" \
    -H "Origin: $origin" -H 'content-type: application/json' --data-binary "@$dir/user.json"

request "open topr" 200 -X POST "$base/auth/open-product" "${session[@]}" \
    -H 'content-type: application/json' -d '{"product":"topr"}'
request "get an access token" 200 "$base/auth/token" "${session[@]}"
(umask 077 && echo "Authorization: Bearer $(jq -r '.token // empty' "$dir/body")" >"$dir/access")

# The query and path have characters that a signature is easy to get wrong over.
request "signed GET reaches the product" 200 "$base/pay/smoke/a%20b?q=x+y&q=%2B&flag" \
    -H "@$dir/access" -H 'X-User-Id: someone-else' -H 'X_User_Id: someone-else' -H 'Cookie: a=b'
check "the prefix is removed" '.path | startswith("/smoke/")'
check "X-User-Id is the gateway's" '.headers["x-user-id"] | startswith("usr_")'
check "no client spelling of it arrives" '[.headers[]] | index("someone-else") == null'
check "no cookie arrives" '.headers | has("cookie") | not'
request "signed POST with a body reaches the product" 200 -X POST "$base/pay/smoke" \
    -H "@$dir/access" -H 'content-type: application/json' -d '{"hello":"world"}'
check "the body arrives" '.body | fromjson | .hello == "world"'
request "another product is refused" 403 "$base/blndr/smoke" -H "@$dir/access"
request "sign-out" 200 -X POST "$base/auth/sign-out" "${session[@]}" \
    -H 'content-type: application/json' -d '{}'

if ((failed)); then
    echo "Some checks failed."
    exit 1
fi
echo "All checks passed. Remove the test user afterwards: $email"
