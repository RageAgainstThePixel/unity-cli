#!/usr/bin/env bash
# Deletes this run's encrypted license artifacts.
# env: GH_TOKEN
set -euo pipefail

if ! ids="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/artifacts?per_page=100" --paginate --jq '.artifacts[] | select(.name | startswith("unity-license-")) | .id')"; then
  echo 'Could not list the run artifacts' >&2
  exit 1
fi
count=0
for id in ${ids}; do
  if ! gh api -X DELETE "repos/${GITHUB_REPOSITORY}/actions/artifacts/${id}"; then
    echo "Could not delete artifact ${id}" >&2
    exit 1
  fi
  count=$((count + 1))
done
echo "Deleted ${count} license artifacts"
