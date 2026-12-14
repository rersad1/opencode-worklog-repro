#!/usr/bin/env bash
# Run only on an isolated local fixture; no model, tokens, or provider calls.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
name="${1:-baseline}"
[[ "$name" =~ ^[a-z][a-z-]+$ ]] || { echo "Invalid profile" >&2; exit 2; }
workspace="$(mktemp -d)"
trap 'rm -rf -- "$workspace"' EXIT
cp -R "$root/invoice-calculator/." "$workspace/"
if [[ "$name" != baseline ]]; then
  test -s "$root/patches/$name.patch" || { echo "No patch for $name" >&2; exit 2; }
  git -C "$workspace" apply --check "$root/patches/$name.patch"
  git -C "$workspace" apply "$root/patches/$name.patch"
fi
shift "$(( $# > 0 ? 1 : 0 ))"
(cd "$workspace" && mvn -B -q "$@" test)
javac -cp "$workspace/target/classes" -d "$workspace/target" "$root/verification/InvoiceContractCheck.java"
status=0
java -cp "$workspace/target/classes:$workspace/target" InvoiceContractCheck > "$workspace/contract.txt" || status=$?
cat "$workspace/contract.txt"
passes="$(grep -c '^PASS ' "$workspace/contract.txt" || true)"
failures="$(grep -c '^FAIL ' "$workspace/contract.txt" || true)"
if [[ "$name" = baseline ]]; then
  [[ "$status" = 1 && "$passes" = 1 && "$failures" = 2 ]]
else
  [[ "$status" = 0 && "$passes" = 3 && "$failures" = 0 ]]
fi
