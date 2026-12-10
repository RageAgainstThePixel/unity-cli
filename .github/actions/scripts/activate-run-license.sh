#!/usr/bin/env bash
# Activates one license for the whole run and encrypts it for upload, so macOS and Linux rows need no sign-in of their own.
# env: UNITY_USERNAME, UNITY_PASSWORD, CI_TOKEN
set -euo pipefail

if [ -z "${UNITY_USERNAME:-}" ] || [ -z "${UNITY_PASSWORD:-}" ] || [ -z "${CI_TOKEN:-}" ]; then
  # pull requests from forks get no secrets; their rows fall back to their own activation
  echo '::warning::No Unity credentials or CI_TOKEN, so this run has no shared license'
  exit 0
fi
unity-cli upm-install --json
# activates before anything else installs the licensing client, as a fresh runner without the Hub does
# for downstream actions; license-context runs after, only to explain a failure
code=0
unity-cli activate-license --license personal || code=$?
if [ "${code}" -ne 0 ]; then
  unity-cli license-context || true
  exit "${code}"
fi
dir="${RUNNER_TEMP}/unity-license"
mkdir -p "${dir}"
license_file="$(unity-cli license-file-path)"
# the key never reaches a command line: openssl reads it from the environment
export LICENSE_KEY="${CI_TOKEN}:${GITHUB_RUN_ID}"
if ! openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -in "${license_file}" -out "${dir}/unity-license.enc" -pass env:LICENSE_KEY; then
  echo 'Could not encrypt the run license' >&2
  exit 1
fi
echo "encrypted=true" >> "${GITHUB_OUTPUT}"
