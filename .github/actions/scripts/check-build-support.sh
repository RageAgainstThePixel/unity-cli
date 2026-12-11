#!/usr/bin/env bash
# Checks UNITY_PROJECT_PATH and sets RUN_BUILD=true when the editor supports the build pipeline package (2019.4+).
# env: MATRIX_UNITY_VERSION
set -euo pipefail

if [ -z "${UNITY_PROJECT_PATH:-}" ]; then
  echo "::error::UNITY_PROJECT_PATH is not set"
  exit 1
fi
version="${MATRIX_UNITY_VERSION}"
major="$(echo "${version}" | cut -d'.' -f1)"
if [ "${major}" -ge 2019 ]; then
  echo "Proceeding with build for Unity version ${version}"
  echo "RUN_BUILD=true" >> "${GITHUB_OUTPUT}"
else
  echo "Skipping build: Unity version ${version} does not support the build pipeline package (requires 2019.4+)"
fi
