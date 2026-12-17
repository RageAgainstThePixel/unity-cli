#!/usr/bin/env bash
# Creates the test project in the workspace and exports UNITY_PROJECT_PATH.
set -euo pipefail

project_root="${GITHUB_WORKSPACE}"
project_path="${project_root}/Unity Project"
major="${UNITY_EDITOR_VERSION%%.*}"
# prefer the built-in 3D template like v3 did; the CLI's "3d" means URP, which older editors don't offer
template="3d"

# project templates start with 2019; older editors create an empty project
create_project() {
  if [ "${major}" -ge 2019 ]; then
    local arch="x86_64"
    if [ "${RUNNER_ARCH}" = "ARM64" ] && [ "${major}" -ge 2021 ]; then
      arch="arm64"
    fi
    unity projects create "Unity Project" --path "${project_root}" --editor-version "${UNITY_EDITOR_VERSION}" --architecture "${arch}" --template "${template}" --no-cloud
  else
    unity-cli run --unity-editor "${UNITY_EDITOR_PATH}" -quit -createProject "${project_path}"
  fi
}

if [ "${major}" -ge 2019 ]; then
  # CLI 1.0.0-beta.15 and newer list templates with `unity templates --editor-version`; older ones need `unity templates list --editor`
  templates_json="$(unity templates --editor-version "${UNITY_EDITOR_VERSION}" --json || unity templates list --editor "${UNITY_EDITOR_VERSION}" --json || true)"
  echo "${templates_json}"
  template="$(printf '%s' "${templates_json}" | node -e '
    let input = ""; process.stdin.on("data", c => input += c).on("end", () => {
      let names = [];
      try { const data = JSON.parse(input).data; names = ((Array.isArray(data) ? data : data && data.items) || []).map(t => t.name || t.id).filter(Boolean); } catch {}
      const preferred = ["com.unity.template.3d", "com.unity.template.3d-cross-platform", "com.unity.template.universal", "com.unity.template.urp-blank"];
      // without a list, editors before 2022 still offer the built-in 3D template but not URP
      process.stdout.write(preferred.find(p => names.includes(p)) || (Number(process.argv[1]) < 2022 ? "com.unity.template.3d" : "3d"));
    });' "${major}")"
  echo "Using project template: ${template}"
fi

for attempt in 1 2 3; do
  echo "Create Unity Project attempt ${attempt}/3"
  if create_project; then
    echo "UNITY_PROJECT_PATH=${project_path}" >> "${GITHUB_ENV}"
    exit 0
  fi
  rm -rf "${project_path}"
  if [ "${attempt}" -lt 3 ]; then
    echo "::warning::Creating the project failed on attempt ${attempt}; retrying after short backoff"
    sleep 10
  fi
done
echo "::error::Failed to create Unity project after 3 attempts"
exit 1
