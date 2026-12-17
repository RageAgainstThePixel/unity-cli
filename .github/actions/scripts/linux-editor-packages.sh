#!/usr/bin/env bash
# Keeps the editor's apt packages in the Actions cache. They come from a mirror that has served them at about 40 kB/s,
# so an apt hook copies every package dpkg installs, and a later run puts them back into apt's archive before
# setup-unity, so apt finds them already downloaded.
#   prepare  writes the cache key outputs and installs the apt hook
#   seed     copies restored packages into apt's archive
#   collect  takes ownership of the collected packages and writes their count output
set -euo pipefail

dir="${RUNNER_TEMP}/apt-packages"
count_debs() { find "${dir}" -maxdepth 1 -name '*.deb' | wc -l | tr -d ' '; }

case "${1:-}" in
  prepare)
    echo "key=unity-linux-packages-${ImageOS}-${ImageVersion}" >> "${GITHUB_OUTPUT}"
    echo "restore-key=unity-linux-packages-${ImageOS}-" >> "${GITHUB_OUTPUT}"
    mkdir -p "${dir}"
    echo "DPkg::Pre-Install-Pkgs {\"xargs -r cp -n -t ${dir}/ || true\";};" | sudo tee /etc/apt/apt.conf.d/99unity-cli-keep-packages > /dev/null
    ;;
  seed)
    count="$(count_debs)"
    echo "Restored ${count} cached packages"
    if [ "${count}" -gt 0 ]; then
      sudo cp -n "${dir}"/*.deb /var/cache/apt/archives/
    fi
    ;;
  collect)
    sudo chown -R "$(id -u):$(id -g)" "${dir}"
    count="$(count_debs)"
    echo "Collected ${count} packages"
    echo "count=${count}" >> "${GITHUB_OUTPUT}"
    ;;
  *)
    echo "usage: $0 prepare|seed|collect" >&2
    exit 2
    ;;
esac
