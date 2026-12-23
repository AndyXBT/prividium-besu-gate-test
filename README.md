# Prividium Core in front of an existing Besu network: where do the controls stop?

A local, single-machine behaviour test. **It is not a security audit, and it does not test Prividium Commander**,
the commercial product. It tests the open-source Prividium Core (RPC proxy and permissions API).

## Versions used for the files in `results/`
| Component | Version |
|---|---|
| Prividium Core | `4f1347d8b42928777afad8902300037e3fbf54e5` (commit dated 2026-11-12) |
| Hyperledger Besu | 26.11.3, 4 QBFT validators; tarball SHA-256 `b72566db39eff87362e850bc7e51192acbfccd4b82d25134e732c02d475977ed` as downloaded |
| Java | OpenJDK 25 |
| Node.js | v22.24.0 (the Core repo's `.nvmrc` says 22.16.0) |
| PostgreSQL | 16.16 |
| pnpm / solc / viem | 10.28.1 / 0.8.30 / 2.38.0 |
| OS | Ubuntu 24.04, 1 vCPU, about 3 GB RAM |

## Steps to reproduce
Use a **disposable Ubuntu 24.04 VM, as root**. The script sets the local `postgres` password to `postgres`,
drops and recreates a database named `gate`, overwrites `apps/permissions-api/.env` in the Core checkout,
creates an OS user `bankuser`, and temporarily adds one iptables rule.
Ports 8000, 8545-8548, 9091 and 30310-30313 must be free.

```bash
apt-get update && apt-get install -y openjdk-25-jre-headless postgresql iptables curl git
# install Node.js 22 first, then:
npm i -g pnpm@10.28.1
git clone https://github.com/matter-labs/prividium-core
git -C prividium-core checkout 4f1347d8b42928777afad8902300037e3fbf54e5
(cd prividium-core && pnpm install --frozen-lockfile)
curl -LO https://github.com/hyperledger/besu/releases/download/26.11.3/besu-26.11.3.tar.gz
tar xzf besu-26.11.3.tar.gz
# from this repository:
./run.sh /path/to/prividium-core /path/to/besu-26.11.3
```
If the run is interrupted during step 6, remove the rule with
`iptables -D OUTPUT -p tcp -m multiport --dports 8545:8548 -m owner --uid-owner bankuser -j REJECT`.

## What is in `results/`
- `summary.txt`: console output, one line per check
- `rpc-raw.jsonl`: raw RPC requests and responses for the labelled checks
- `audit-events.json`, `audit-db-mutations.json`: what Prividium's audit API returned
- `versions.json`, `db-setup.log`, `iptables.txt`

Keys are random on every run, so addresses and hashes differ between runs. Private keys and session tokens are not written to `results/`.

## Observed
1. With the same session token, removing the officer's role or deleting the function rule caused the next proxy request to be refused. The same account could still send straight to the node.
2. `eth_getLogs` through the proxy returned all 4 events to the auditor, only their own to each customer, and none to users without an event rule (including the officer who sent the loans). The node returned all 4 without login.
3. Deployment through the proxy was refused without `contract_deployment` and succeeded after it was granted. Direct deployment to the node succeeded without it.
4. The Besu account allowlist and Prividium rules acted separately. Either could refuse a proxied transaction; only the allowlist applied to direct ones. An account removed from the allowlist could still read through `eth_call` on the node.
5. Prividium's audit API listed administrative changes and logins. The hashes of the two marker transactions were not found in a full data dump of its database, nor the proxy one in its info-level application log.
6. With the iptables rule, `bankuser` could not reach ports 8545-8548 but could reach the proxy port, and Prividium still reached the node.

Refusals came back as HTTP 200 with a JSON-RPC error (`-32001` from Prividium, `-32007` from Besu).

## Limits
- One machine, one Prividium instance, one contract written for this test with **no access control of its own**.
- Revocation was checked with sequential requests; concurrency, several API replicas and in-flight transactions were not tested.
- Check 5 covers only the database and one log level. It says nothing about Commander, which Matter Labs describes as recording transaction status, logs and refusal reasons, nor about logs you could export elsewhere.
- Step 6 is a per-user firewall rule on one host, standing in for real network segmentation. The reachability probe used `eth_blockNumber`, and port 8000 was probed at `/rpc` without a session.
- The ZKsync OS path, multi-organisation mode, WebSocket, P2P ports and the block explorer were not tested.
