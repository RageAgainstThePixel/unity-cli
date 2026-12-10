#!/usr/bin/env bash
# Activates the row's license: the run license when there is one, otherwise the account.
# env: UNITY_LICENSE (optional), UNITY_USERNAME, UNITY_PASSWORD
set -euo pipefail

unity-cli license-context
major="${UNITY_EDITOR_VERSION%%.*}"
# Windows runners are a new machine every job, and 4.x and 5.x editors need their own license version, so both
# always activate with the account
if [ "${RUNNER_OS}" = "Windows" ] || [ "${major}" -lt 2017 ]; then
  unset UNITY_LICENSE
fi
# activate-license writes license-source=license-file|account to this step's outputs
unity-cli activate-license --license personal
rm -rf "${RUNNER_TEMP}/unity-license"
