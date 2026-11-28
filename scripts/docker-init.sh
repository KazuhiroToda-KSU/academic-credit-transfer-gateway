#!/usr/bin/env bash
#
# Idempotent bootstrap for the Docker-compose stack.
#
# For each institution slug passed as an argument:
#   1. generate-keys  if keys/<slug>/{private,public}.jwk.json is missing
#   2. generate-tls-cert  if keys/<slug>/tls.{key,crt} is missing
#
# Then regenerate the Docker-variant trust lists so each institution's
# trust list embeds the current peer set of JWS public keys + TLS certs.
#
# Usage (called from docker-compose `init` service):
#   bash scripts/docker-init.sh univ-a univ-b
#   TLS_EXTRA_HOSTNAMES=gateway.univ-a.example bash scripts/docker-init.sh univ-a
#
# Re-running the script after the artifacts already exist is a no-op for
# key/cert generation and only refreshes the trust lists — safe to run
# every `docker compose up`.

set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <slug>..." >&2
  echo "  e.g.  $0 univ-a univ-b" >&2
  exit 1
fi

KID="${INIT_KID:-gw-2026-01}"

for slug in "$@"; do
  if [ -f "keys/${slug}/private.jwk.json" ] && [ -f "keys/${slug}/public.jwk.json" ]; then
    echo "[init] keys/${slug}/*.jwk.json already present — skip generate-keys"
  else
    echo "[init] generate-keys ${slug} ${KID}"
    pnpm generate-keys "${slug}" "${KID}"
  fi

  if [ -f "keys/${slug}/tls.key" ] && [ -f "keys/${slug}/tls.crt" ]; then
    echo "[init] keys/${slug}/tls.{key,crt} already present — skip generate-tls-cert"
  else
    echo "[init] generate-tls-cert ${slug}"
    # The certificate must name every hostname a partner uses to reach this
    # Gateway (the host part of its gateway_url). TLS_EXTRA_HOSTNAMES adds
    # names to the bundled service name, separated by commas.
    host_args=(--hostname "${slug}")
    IFS=',' read -r -a extra_hosts <<< "${TLS_EXTRA_HOSTNAMES:-}"
    for h in ${extra_hosts[@]+"${extra_hosts[@]}"}; do
      [ -n "${h}" ] && host_args+=(--hostname "${h}")
    done
    pnpm generate-tls-cert "${slug}" \
      --iss "https://${slug}.example" \
      "${host_args[@]}"
  fi
done

echo "[init] regenerate-trust-lists-docker"
pnpm regenerate-trust-lists-docker

echo "[init] ✓ bootstrap complete for: $*"
