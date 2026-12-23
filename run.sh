#!/usr/bin/env bash
# Usage (root, on a disposable VM): ./run.sh /path/to/prividium-core /path/to/besu-26.11.3
set -euo pipefail
cd "$(dirname "$0")"
export JAVA_HOME="${BESU_JAVA_HOME:-$(ls -d /usr/lib/jvm/java-25* | head -1)}"
export PATH="$JAVA_HOME/bin:$PATH"
[ -d node_modules ] || npm install --no-audit --no-fund
service postgresql start
su postgres -c "psql -qc \"alter user postgres password 'postgres'\""
(cd "$1/packages/prividium-sdk" && pnpm run build >/dev/null)
trap 'pkill -f "[b]esu.*work/nodes" || true' EXIT
node scripts/test.mjs "$(realpath "$1")" "$(realpath "$2")"
