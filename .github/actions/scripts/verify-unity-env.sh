#!/usr/bin/env bash
# Checks the variables setup-unity exports and writes the resolved editor to the step summary.
# env: MATRIX_UNITY_VERSION
set -euo pipefail

echo "UNITY_CLI_PATH: ${UNITY_CLI_PATH:-}"
echo "UNITY_CLI_VERSION: ${UNITY_CLI_VERSION:-}"
echo "UNITY_EDITOR_PATH: ${UNITY_EDITOR_PATH:-}"
echo "UNITY_PROJECT_PATH: ${UNITY_PROJECT_PATH:-}" # expected to be empty at this point
echo "UNITY_EDITOR_VERSION: ${UNITY_EDITOR_VERSION:-}"
echo "UNITY_EDITOR_CHANGESET: ${UNITY_EDITOR_CHANGESET:-}"
echo "UNITY_EDITOR_CHANNELS: ${UNITY_EDITOR_CHANNELS:-}"

if [ -z "${UNITY_CLI_PATH:-}" ]; then
  echo "::error::UNITY_CLI_PATH is not set"
  exit 1
fi
unity --version

if [ "${MATRIX_UNITY_VERSION}" = "none" ]; then
  exit 0
fi
if [ -z "${UNITY_EDITOR_PATH:-}" ]; then
  echo "::error::UNITY_EDITOR_PATH is not set"
  exit 1
fi
{
  echo "### Resolved Unity editor"
  echo ""
  echo "- version: \`${UNITY_EDITOR_VERSION:-n/a}\`"
  echo "- changeset: \`${UNITY_EDITOR_CHANGESET:-n/a}\`"
  echo "- channels: \`${UNITY_EDITOR_CHANNELS:-f}\`"
  echo "- path: \`${UNITY_EDITOR_PATH:-n/a}\`"
} >> "${GITHUB_STEP_SUMMARY}"
