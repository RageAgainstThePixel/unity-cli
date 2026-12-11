#!/usr/bin/env bash
# Installs the official CLI and the row's editor and build target.
# env: MATRIX_UNITY_VERSION, MATRIX_BUILD_TARGET, MATRIX_CHANNEL, MATRIX_CHANGESET
set -euo pipefail

unity-cli upm-install --json
UPM_VER=$(unity-cli upm-version | tr -d '\n\r')
echo "UPM CLI version: ${UPM_VER}"
if ! [[ "${UPM_VER}" =~ ^v[0-9] ]]; then
  echo "::error::upm-version expected a v-prefixed release (e.g. v9.0.0); got: ${UPM_VER}"
  exit 1
fi
if [ "${MATRIX_UNITY_VERSION}" = "none" ]; then
  # the official CLI installs on first use; license-context needs it and no editor
  unity-cli license-context
  exit 0
fi
setup_cmd=(
  unity-cli setup-unity
  --unity-version "${MATRIX_UNITY_VERSION}"
  --build-targets "${MATRIX_BUILD_TARGET:-}"
  --json
)
# each row tests the newest build of its stream: a final release still wins once the stream has one,
# while streams that only have betas or alphas so far (such as 6000.7 and 7000.0) resolve to those
channel="${MATRIX_CHANNEL:-f,b,a}"
changeset="${MATRIX_CHANGESET:-}"
if [ -n "${channel}" ]; then
  setup_cmd+=(--channel "${channel}")
fi
if [ -n "${changeset}" ]; then
  setup_cmd+=(--changeset "${changeset}")
fi
"${setup_cmd[@]}"
