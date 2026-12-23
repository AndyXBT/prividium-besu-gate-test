#!/usr/bin/env bash
# Four-validator QBFT network on one host. Usage: start-besu.sh <besu-home> <workdir>
set -euo pipefail
BESU="$1/bin/besu"; W="$2"
rm -rf "$W/net" "$W/nodes"; mkdir -p "$W/nodes"
cat > "$W/qbft.json" <<J
{ "genesis": { "config": { "chainId": 2718, "berlinBlock": 0, "londonBlock": 0, "shanghaiTime": 0,
      "zeroBaseFee": true,
      "qbft": { "blockperiodseconds": 2, "epochlength": 30000, "requesttimeoutseconds": 10 } },
    "gasLimit": "0x1fffffffffffff", "difficulty": "0x1", "alloc": {},
    "mixHash": "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365" },
  "blockchain": { "nodes": { "generate": true, "count": 4 } } }
J
"$BESU" operator generate-blockchain-config --config-file="$W/qbft.json" --to="$W/net" --private-key-file-name=key >"$W/genesis-gen.log" 2>&1 || { cat "$W/genesis-gen.log" >&2; exit 1; }
keys=("$W"/net/keys/*)
enodes=()
for i in 0 1 2 3; do
  enodes+=("\"enode://$(sed 's/^0x//' "${keys[$i]}/key.pub")@127.0.0.1:$((30310+i))\"")
done
list=$(IFS=,; echo "${enodes[*]}")
for i in 0 1 2 3; do
  d="$W/nodes/$i"; mkdir -p "$d/data"
  echo "[$list]" > "$d/data/static-nodes.json"
  cp "$W/accounts_allowlist.toml" "$d/accounts.toml"
  BESU_OPTS="-Xmx300m" nohup "$BESU" --data-path="$d/data" --genesis-file="$W/net/genesis.json" \
    --node-private-key-file="${keys[$i]}/key" --discovery-enabled=false --p2p-port=$((30310+i)) \
    --rpc-http-enabled --rpc-http-port=$((8545+i)) --rpc-http-api=ETH,NET,WEB3,QBFT,PERM \
    --min-gas-price=0 --permissions-accounts-config-file-enabled=true \
    --permissions-accounts-config-file="$d/accounts.toml" >"$d/besu.log" 2>&1 &
done
