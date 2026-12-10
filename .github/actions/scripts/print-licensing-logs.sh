#!/usr/bin/env bash
# Prints the licensing log paths and reports any that are missing.
set -euo pipefail

client_log="$(unity-cli licensing-client-logs)"
audit_log="$(unity-cli licensing-audit-logs)"
echo "Licensing Client Log Path: ${client_log}"
echo "Licensing Audit Log Path: ${audit_log}"
if [ ! -f "${client_log}" ]; then
  echo "::error::Licensing Client log file does not exist at ${client_log}"
fi
if [ ! -f "${audit_log}" ]; then
  echo "::error::Licensing Audit log file does not exist at ${audit_log}"
fi
