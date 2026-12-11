#!/usr/bin/env bash
# Decrypts the run license the license job uploaded and writes its path to the step outputs.
# env: CI_TOKEN
set -euo pipefail

dir="${RUNNER_TEMP}/unity-license"
license="${dir}/Unity_lic.ulf"
# the key never reaches a command line: openssl reads it from the environment
export LICENSE_KEY="${CI_TOKEN:-}:${GITHUB_RUN_ID}"
if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in "${dir}/unity-license.enc" -out "${license}" -pass env:LICENSE_KEY; then
  echo 'Could not decrypt the run license' >&2
  exit 1
fi
echo "path=${license}" >> "${GITHUB_OUTPUT}"
