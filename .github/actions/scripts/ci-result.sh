#!/usr/bin/env bash
# The one gate for the whole run: any failed or cancelled job fails it, and so does a matrix that never ran.
# env: RESULTS, SETUP_RESULT, VALIDATE_RESULT
set -euo pipefail

echo "Job results: ${RESULTS}"
for result in ${RESULTS}; do
  if [ "${result}" = "failure" ] || [ "${result}" = "cancelled" ]; then
    echo "::error::At least one job ended with ${result}"
    exit 1
  fi
done
# an empty or skipped matrix would otherwise pass with no tests
if [ "${SETUP_RESULT}" != "success" ] || [ "${VALIDATE_RESULT}" != "success" ]; then
  echo "::error::No Unity rows ran (setup: ${SETUP_RESULT}, validate: ${VALIDATE_RESULT})"
  exit 1
fi
