#!/usr/bin/env bash
# Checks an install-only row: the editor exists, the Hub install path is back where it was after a roomy drive
# install, the CLI still finds the editor, and `editors verify` reports every module on disk.
# env: MATRIX_BUILD_TARGETS, MATRIX_MODULES
set -euo pipefail

echo "UNITY_EDITOR_PATH: ${UNITY_EDITOR_PATH:-}"
echo "UNITY_EDITOR_VERSION: ${UNITY_EDITOR_VERSION:-}"
if [ -z "${UNITY_EDITOR_PATH:-}" ] || [ ! -e "${UNITY_EDITOR_PATH}" ]; then
  echo "::error::The installed editor was not found at '${UNITY_EDITOR_PATH:-}'"
  exit 1
fi
{
  echo "### Installed Unity editor"
  echo ""
  echo "- version: \`${UNITY_EDITOR_VERSION:-n/a}\`"
  echo "- build targets: \`${MATRIX_BUILD_TARGETS:-}\`"
  echo "- modules: \`${MATRIX_MODULES:-}\`"
} >> "${GITHUB_STEP_SUMMARY}"

# editors before 2017 are not installed with the CLI
if [ "${UNITY_EDITOR_VERSION%%.*}" -lt 2017 ]; then
  echo "Unity ${UNITY_EDITOR_VERSION} is not installed with the CLI"
  exit 0
fi

install_path="$(unity install-path --get --json --no-banner)"
echo "${install_path}"
if echo "${install_path}" | grep -qiE '"path": *"[D-Zd-z]:'; then
  echo "::error::The Unity Hub install path was left on another drive"
  exit 1
fi

editor_lookup="$(unity editors path "${UNITY_EDITOR_VERSION}" --json --no-banner)"
echo "${editor_lookup}"
if ! echo "${editor_lookup}" | grep -q '"success": *true'; then
  echo "::error::The CLI does not find the installed editor after the install"
  exit 1
fi

verify="$(unity editors verify "${UNITY_EDITOR_VERSION}" --json --no-banner)"
echo "${verify}"
if ! echo "${verify}" | grep -q '"ok": *true'; then
  echo "::error::unity editors verify does not report the install as complete"
  exit 1
fi
