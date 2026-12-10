#!/usr/bin/env bash
# Fails when a UTP failure marker hides in the logs or no UTP log was produced at all (a false green).
set -euo pipefail

# keep this alternation in sync with the hard failures in run-utp-tests.sh
failure_markers='One or more tests did not meet expectations|was expected to succeed but failed|produced UTP errors but was expected to succeed|No \*-utp-json.log artifacts were produced|No UTP scenarios were executed'
log_dir="${UNITY_PROJECT_PATH}/Builds/Logs"
artifacts_dir="${GITHUB_WORKSPACE}/utp-artifacts"

scan_markers() {
  if command -v rg > /dev/null 2>&1; then
    rg -n --no-ignore -S "${failure_markers}" "$1"
  else
    grep -RInE "${failure_markers}" "$1"
  fi
}

marker_found=0
for dir in "${log_dir}" "${artifacts_dir}"; do
  if [ -d "${dir}" ] && scan_markers "${dir}"; then
    echo "::error::Hidden UTP failure marker detected in ${dir}"
    marker_found=1
  fi
done

utp_count=0
if [ -d "${log_dir}" ]; then
  utp_count="$(find "${log_dir}" -maxdepth 1 -type f -name '*-utp-json.log' | wc -l | tr -d ' ')"
fi
if [ "${utp_count}" -eq 0 ] && [ -d "${artifacts_dir}" ]; then
  utp_count="$(find "${artifacts_dir}" -type f -name '*-utp-json.log' | wc -l | tr -d ' ')"
fi
if [ "${utp_count}" -eq 0 ]; then
  echo "::error::RUN_BUILD=true but no *-utp-json.log found under Logs or utp-artifacts (possible false-green / harness abort)"
  exit 1
fi
exit "${marker_found}"
