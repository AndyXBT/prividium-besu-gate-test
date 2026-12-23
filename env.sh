#!/usr/bin/env bash
# Writes the Prividium Core .env from its own example. Usage: env.sh <core-dir> <admin-address>
set -euo pipefail
cd "$1/apps/permissions-api"
set_() { sed -i "/^$1=/d" .env; echo "$1=$2" >> .env; }
cp .env.example .env
set_ DATABASE_URL postgres://postgres:postgres@localhost:5432/gate
set_ SEQUENCER_RPC_URL http://127.0.0.1:8545
set_ TARGET_CHAIN_TYPE besu
set_ AUTH_METHODS crypto_native
set_ SIWE_CHAIN_ID 2718
set_ CRYPTO_NATIVE_ADMIN_WALLETS "$2"
set_ KNOWN_DEV_WALLETS_ALLOWLIST ""
set_ FAUCET_ENABLED false
set_ LOG_LEVEL info
