#!/usr/bin/env bash
# Writes a per-row artifact name, so parallel matrix rows never collide.
# env: MATRIX_OS, MATRIX_UNITY_VERSION, MATRIX_BUILD_TARGET, MATRIX_BUILD_ARGS, MATRIX_NAME
set -euo pipefail

unity_version="${MATRIX_UNITY_VERSION//'*'/x}"
bt="${MATRIX_BUILD_TARGET:-none}"
base="${MATRIX_OS}-${unity_version}-${bt}"
ba="${MATRIX_BUILD_ARGS:-}"
if [ -n "${ba}" ]; then
  if command -v sha256sum > /dev/null 2>&1; then
    bah="$(printf '%s' "${ba}" | sha256sum | awk '{print $1}' | cut -c1-12)"
  else
    bah="$(printf '%s' "${ba}" | shasum -a 256 | awk '{print $1}' | cut -c1-12)"
  fi
  base="${base}-ba${bah}"
fi
mname="${MATRIX_NAME:-}"
if [ -n "${mname}" ]; then
  slug="$(printf '%s' "${mname}" | sed 's/[^a-zA-Z0-9._-]/_/g' | cut -c1-100)"
  base="${slug}__${base}"
fi
echo "name=${base}-utp-batch-logs" >> "${GITHUB_OUTPUT}"
