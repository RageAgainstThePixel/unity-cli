#!/usr/bin/env bash
# Fails when the install rows drift from the build rows unity-setup tests.
# env: GH_TOKEN
set -euo pipefail

# the rows that install something: the build targets and modules of each OS, without the "None" rows
rows='[.include[] | select((."build-targets" // "None") != "None") | {os, "build-targets", modules}] | sort_by(.os)'
for pair in install-options.json:build-options.json install-options-legacy.json:build-options-legacy.json; do
  ours=".github/workflows/${pair%%:*}"
  theirs_name="${pair##*:}"
  theirs="$(mktemp)"
  gh api "repos/RageAgainstThePixel/unity-setup/contents/.github/workflows/${theirs_name}?ref=main" -H 'Accept: application/vnd.github.raw+json' > "${theirs}"
  if ! diff <(jq -S "${rows}" "${ours}") <(jq -S "${rows}" "${theirs}"); then
    echo "::error::${ours} installs different targets or modules than unity-setup's ${theirs_name}"
    exit 1
  fi
  echo "${ours} matches unity-setup ${theirs_name}"
done
