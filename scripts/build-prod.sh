#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Match the clean install recorded by scripts/post-merge.sh. Never reuse
# an unmarked dependency tree or a tree built for a different lock/runtime.
stamp=node_modules/.post-merge-install
fingerprint=$( { sha256sum package.json package-lock.json; node --version; npm --version; } | sha256sum)
if [[ -f "$stamp" && "$(cat "$stamp")" == "$fingerprint" &&
      -x node_modules/.bin/next && -x node_modules/.bin/tsc ]] &&
   npm ls --include=dev --depth=0 >/dev/null; then
  echo "[inventory] Reusing matching locked dependencies"
else
  echo "[inventory] Installing locked dependencies including TypeScript"
  # NODE_ENV=production otherwise omits the compiler and type declarations.
  npm ci --include=dev --prefer-offline --no-fund
  printf '%s\n' "$fingerprint" > "$stamp"
fi

echo "[inventory] Starting Next.js production build"
npm run build
