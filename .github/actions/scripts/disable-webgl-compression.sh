#!/usr/bin/env bash
# Turns WebGL compression off: Brotli on the .wasm takes minutes per build and the tests never serve the player.
set -euo pipefail

path="${UNITY_PROJECT_PATH}/ProjectSettings/ProjectSettings.asset"
# 0 is Brotli, 1 is Gzip and 2 is Disabled
if grep -Eq '^[[:blank:]]*webGLCompressionFormat:' "${path}"; then
  # -i with a suffix works with both GNU and BSD sed
  sed -E -i.bak 's/^([[:blank:]]*)webGLCompressionFormat:.*$/\1webGLCompressionFormat: 2/' "${path}"
  rm -f "${path}.bak"
else
  # the asset holds only the PlayerSettings document, whose keys sit two spaces in
  if [ -n "$(tail -c 1 "${path}")" ]; then
    printf '\n' >> "${path}"
  fi
  printf '  webGLCompressionFormat: 2\n' >> "${path}"
fi
grep 'webGLCompressionFormat' "${path}"
