#!/usr/bin/env bash
set -euo pipefail

_UTP_HELPERS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/utp-ci-assertion-helpers.sh"
# shellcheck source=utp-ci-assertion-helpers.sh
source "$_UTP_HELPERS"

UNITY_PROJECT_PATH=${UNITY_PROJECT_PATH:?UNITY_PROJECT_PATH is required}
BUILD_TARGET=${BUILD_TARGET:?BUILD_TARGET is required}
BUILD_ARGS=${BUILD_ARGS:-}
TESTS_INPUT=${TESTS_INPUT:-}

if printf '%s' "$BUILD_ARGS" | grep -qE '[;&`|]'; then
  echo "::error::BUILD_ARGS contains disallowed shell metacharacters"
  exit 1
fi

declare -a build_args=()
if [ -n "$BUILD_ARGS" ]; then
  # Split on whitespace into an array without invoking the shell
  read -r -a build_args <<< "$BUILD_ARGS"
fi

IFS=',' read -ra tests <<< "$TESTS_INPUT"
failures=0
scenarios_run=0

# Bash 3.2-safe (macOS /bin/bash): avoid declare -A with unquoted keys under set -u.
is_known_utp_test() {
  case "$1" in
    CompilerWarnings|CompilerErrors|BuildWarnings|BuildErrors|PlaymodeTestsErrors|EditmodeTestsErrors|EditmodeTestsPassing|EditmodeTestsSkipped|PlaymodeTestsPassing|PlaymodeTestsSkipped|EditmodeSuite|PlaymodeSuite)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

effective_tests=0
declare -a selected_tests=()
for raw_test in "${tests[@]}"; do
  tname="$(echo "$raw_test" | xargs)"
  if [ -n "$tname" ] && [ "$tname" != "None" ]; then
    if ! is_known_utp_test "$tname"; then
      echo "::error::TESTS_INPUT includes unknown test selection '$tname'"
      exit 1
    fi
    selected_tests+=("$tname")
    effective_tests=$((effective_tests + 1))
  fi
done
if [ "$effective_tests" -eq 0 ]; then
  echo "::error::TESTS_INPUT is empty or contains no runnable test entries"
  exit 1
fi

clean_tests() {
  rm -f "$UNITY_PROJECT_PATH/Assets/UnityCliTests"/*.cs 2>/dev/null || true
  rm -f "$UNITY_PROJECT_PATH/Assets/Editor/UnityCliTests"/*.cs 2>/dev/null || true
  rm -f "$UNITY_PROJECT_PATH/Assets/Tests/PlayMode/UnityCliTests"/*.cs 2>/dev/null || true
  rm -f "$UNITY_PROJECT_PATH/Assets/Tests/EditMode/UnityCliTests"/*.cs 2>/dev/null || true
  rm -f "$UNITY_PROJECT_PATH/Assets/Tests/EditMode/UnityCliTests"/*.asmdef 2>/dev/null || true
  rm -f "$UNITY_PROJECT_PATH/Assets/Tests/EditMode/Editor/UnityCliTests"/*.cs 2>/dev/null || true
}

clean_build_outputs() {
  rm -rf "$UNITY_PROJECT_PATH/Builds" 2>/dev/null || true
  mkdir -p "$UNITY_PROJECT_PATH/Builds/Logs"
}

# Expectations for each synthetic test
# expected_status: 0 = should succeed, 1 = should fail
expected_status_for() {
  case "$1" in
    CompilerWarnings|BuildWarnings) echo 0 ;;
    CompilerErrors|BuildErrors) echo 1 ;;
    PlaymodeTestsErrors|EditmodeTestsErrors) echo 1 ;;
    EditmodeSuite|PlaymodeSuite) echo 1 ;;
    EditmodeTestsPassing|EditmodeTestsSkipped|PlaymodeTestsPassing|PlaymodeTestsSkipped) echo 0 ;;
    *) echo 0 ;;
  esac
}

expected_message_for() {
  case "$1" in
    CompilerErrors) echo "Intentional compiler error" ;;
    BuildErrors) echo "Intentional build failure" ;;
    PlaymodeTestsErrors|PlaymodeSuite) echo "Intentional playmode failure" ;;
    EditmodeTestsErrors|EditmodeSuite) echo "Intentional editmode failure" ;;
    CompilerWarnings) echo "Intentional warning" ;;
    BuildWarnings) echo "Intentional build warning" ;;
    *) echo "" ;;
  esac
}

echo "UTP preflight: selected ${effective_tests} scenario(s): ${selected_tests[*]}"
for tname in "${selected_tests[@]}"; do
  echo " - ${tname}: expected_status=$(expected_status_for "$tname") expected_message='$(expected_message_for "$tname")'"
done

mkdir -p "$GITHUB_WORKSPACE/utp-artifacts"

for raw_test in "${tests[@]}"; do
  test_name="$(echo "$raw_test" | xargs)"
  if [ -z "$test_name" ] || [ "$test_name" = "None" ]; then
    echo "Skipping empty/None test entry"
    continue
  fi

  scenarios_run=$((scenarios_run + 1))

  src="$GITHUB_WORKSPACE/unity-tests/${test_name}.cs"
  is_suite=0
  case "$test_name" in
    EditmodeSuite|PlaymodeSuite) is_suite=1 ;;
  esac
  if [ "$is_suite" -eq 0 ] && [ ! -f "$src" ]; then
    echo "::error::Requested test '$test_name' not found at $src"
    failures=$((failures+1))
    continue
  fi

  clean_tests
  clean_build_outputs

  asmdef_src=""

  case "$test_name" in
    CompilerWarnings|CompilerErrors)
      dest="$UNITY_PROJECT_PATH/Assets/UnityCliTests"
      ;;
    BuildWarnings|BuildErrors)
      dest="$UNITY_PROJECT_PATH/Assets/Editor/UnityCliTests"
      ;;
    PlaymodeTestsErrors|PlaymodeTestsPassing|PlaymodeTestsSkipped)
      dest="$UNITY_PROJECT_PATH/Assets/Tests/PlayMode/UnityCliTests"
      asmdef_src="$GITHUB_WORKSPACE/unity-tests/UnityCliTests.PlayMode.asmdef"
      ;;
    EditmodeTestsErrors|EditmodeTestsPassing|EditmodeTestsSkipped)
      dest="$UNITY_PROJECT_PATH/Assets/Tests/EditMode/UnityCliTests"
      asmdef_src="$GITHUB_WORKSPACE/unity-tests/UnityCliTests.EditMode.Editor.asmdef"
      ;;
    EditmodeSuite)
      dest="$UNITY_PROJECT_PATH/Assets/Tests/EditMode/UnityCliTests"
      asmdef_src="$GITHUB_WORKSPACE/unity-tests/UnityCliTests.EditMode.Editor.asmdef"
      suite_sources="EditmodeTestsErrors,EditmodeTestsPassing,EditmodeTestsSkipped"
      ;;
    PlaymodeSuite)
      dest="$UNITY_PROJECT_PATH/Assets/Tests/PlayMode/UnityCliTests"
      asmdef_src="$GITHUB_WORKSPACE/unity-tests/UnityCliTests.PlayMode.asmdef"
      suite_sources="PlaymodeTestsErrors,PlaymodeTestsPassing,PlaymodeTestsSkipped"
      ;;
    *)
      echo "::error::Unknown test selection '$test_name'"
      failures=$((failures+1))
      continue
      ;;
  esac

  mkdir -p "$dest"
  if [ -n "$asmdef_src" ]; then
    if [ ! -f "$asmdef_src" ]; then
      echo "::error::Assembly definition for tests not found at $asmdef_src"
      failures=$((failures+1))
      continue
    fi
    cp "$asmdef_src" "$dest/"
  fi

  if [ -n "${suite_sources:-}" ]; then
    IFS=',' read -ra suite_files <<< "$suite_sources"
    for f in "${suite_files[@]}"; do
      f="${f// /}"
      suite_src="$GITHUB_WORKSPACE/unity-tests/${f}.cs"
      if [ -f "$suite_src" ]; then
        cp "$suite_src" "$dest/"
      fi
    done
    unset suite_sources
    echo "Running suite: $test_name (copied ${#suite_files[@]} test files to $dest)"
  elif [ -f "$src" ]; then
    cp "$src" "$dest/"
    echo "Running test: $test_name (copied to $dest)"
  else
    echo "::error::Requested test '$test_name' not found at $src"
    failures=$((failures+1))
    continue
  fi

  validate_rc=0
  build_rc=0

  ran_custom_flow=0
  expected_for_flow=$(expected_status_for "$test_name")

  if [ "$test_name" = "EditmodeTestsErrors" ] || [ "$test_name" = "EditmodeTestsPassing" ] || [ "$test_name" = "EditmodeTestsSkipped" ] || [ "$test_name" = "EditmodeSuite" ]; then
    unity_rc=0
    unity-cli run --log-name "${test_name}-EditMode" -runTests -testPlatform editmode -assemblyNames "UnityCli.EditMode.EditorTests" -testResults "$UNITY_PROJECT_PATH/Builds/Logs/${test_name}-results.xml" -quit || unity_rc=$?

    results_xml=""
    if results_xml="$(find_nunit_results_xml "$test_name")"; then
      :
    else
      results_xml=""
    fi

    xml_ok=0
    if [ -n "$results_xml" ] && [ -f "$results_xml" ] && grep -q "<test-case[[:space:]>]" "$results_xml" 2>/dev/null; then
      xml_ok=1
    fi

    validate_rc=$unity_rc
    if [ "$xml_ok" -eq 0 ]; then
      if [ "$unity_rc" -ne 0 ]; then
        validate_rc=$unity_rc
      elif [ "$expected_for_flow" -eq 0 ] && edit_play_log_suggests_tests_completed_ok "$test_name" "EditMode"; then
        validate_rc=0
        echo "::notice::${test_name}: using log-based test completion evidence (no NUnit XML with <test-case> at expected path)"
      elif [ "$expected_for_flow" -eq 0 ]; then
        validate_rc=1
        echo "::warning::${test_name}: no NUnit XML with <test-case> and no trustworthy log completion markers (unity_rc=$unity_rc)"
      else
        validate_rc=$unity_rc
      fi
    fi

    build_rc=$validate_rc
    ran_custom_flow=1
  fi

  if [ "$test_name" = "PlaymodeTestsErrors" ] || [ "$test_name" = "PlaymodeTestsPassing" ] || [ "$test_name" = "PlaymodeTestsSkipped" ] || [ "$test_name" = "PlaymodeSuite" ]; then
    unity_rc=0
    unity-cli run --log-name "${test_name}-PlayMode" -runTests -testPlatform playmode -assemblyNames "UnityCli.PlayMode.Tests" -testResults "$UNITY_PROJECT_PATH/Builds/Logs/${test_name}-results.xml" -quit || unity_rc=$?

    results_xml=""
    if results_xml="$(find_nunit_results_xml "$test_name")"; then
      :
    else
      results_xml=""
    fi

    xml_ok=0
    if [ -n "$results_xml" ] && [ -f "$results_xml" ] && grep -q "<test-case[[:space:]>]" "$results_xml" 2>/dev/null; then
      xml_ok=1
    fi

    validate_rc=$unity_rc
    if [ "$xml_ok" -eq 0 ]; then
      if [ "$unity_rc" -ne 0 ]; then
        validate_rc=$unity_rc
      elif [ "$expected_for_flow" -eq 0 ] && edit_play_log_suggests_tests_completed_ok "$test_name" "PlayMode"; then
        validate_rc=0
        echo "::notice::${test_name}: using log-based test completion evidence (no NUnit XML with <test-case> at expected path)"
      elif [ "$expected_for_flow" -eq 0 ]; then
        validate_rc=1
        echo "::warning::${test_name}: no NUnit XML with <test-case> and no trustworthy log completion markers (unity_rc=$unity_rc)"
      else
        validate_rc=$unity_rc
      fi
    fi

    build_rc=$validate_rc
    ran_custom_flow=1
  fi

  if [ "$ran_custom_flow" -eq 0 ]; then
    unity-cli run --log-name "${test_name}-Validate" -quit -executeMethod Utilities.Editor.BuildPipeline.UnityPlayerBuildTools.ValidateProject -importTMProEssentialsAsset || validate_rc=$?

    build_cmd=(
      unity-cli run
      --log-name "${test_name}-Build"
      -buildTarget "$BUILD_TARGET"
      -quit
      -executeMethod Utilities.Editor.BuildPipeline.UnityPlayerBuildTools.StartCommandLineBuild
      -sceneList Assets/Scenes/SampleScene.unity
    )

    if [ ${#build_args[@]} -gt 0 ]; then
      build_cmd+=("${build_args[@]}")
    fi

    "${build_cmd[@]}" || build_rc=$?

    # il2cpp itself crashes now and then on Linux (exit 139) in the Unity 6.0 and 6.1 editors, with no error in the code
    # being built; the same build passes when repeated. Gradle also fails now and then fetching its plugins from Google or
    # Maven Central (a 429 or 5xx, so nothing is resolved). Only those failures are repeated, and the failed attempt's logs
    # move aside so they do not count against the scenario.
    for retry in 1 2; do
      if [ "$build_rc" -eq 0 ]; then
        break
      fi
      crashed_log="$(find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "${test_name}-Build-*.log" ! -name '*-utp-json.log' -print0 2>/dev/null | xargs -0 -r grep -l -E 'il2cpp.*Segmentation fault|139 \(Segmentation fault\)|could not resolve plugin artifact|Could not (GET|HEAD|resolve) .*(https?://|com\.android)|Received status code (429|5[0-9][0-9]) from server' 2>/dev/null | head -n 1 || true)"
      if [ -z "$crashed_log" ]; then
        break
      fi
      echo "::warning::${test_name}: the build hit a known transient failure (an il2cpp crash or a Gradle repository fetch); repeating it (retry ${retry} of 2)"
      # what the machine looked like, so a repeating crash can be traced to memory, limits or the kernel
      echo "::group::${test_name}: machine state after the failed build"
      free -m 2>/dev/null || true
      ulimit -a 2>/dev/null || true
      df -h / "$UNITY_PROJECT_PATH" 2>/dev/null || true
      (sudo -n dmesg 2>/dev/null | tail -n 25) || true
      for url in https://dl.google.com/dl/android/maven2/com/android/application/com.android.application.gradle.plugin/9.1.1/com.android.application.gradle.plugin-9.1.1.pom https://plugins.gradle.org/m2/ https://repo.maven.apache.org/maven2/; do
        echo "${url} -> $(curl -sS -o /dev/null -m 20 -w '%{http_code}' "${url}" 2>&1 || true)"
      done
      echo "::endgroup::"
      mkdir -p "$UNITY_PROJECT_PATH/Builds/Logs/crashed-attempts"
      find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "${test_name}-Build-*" -exec mv -f {} "$UNITY_PROJECT_PATH/Builds/Logs/crashed-attempts/" \;
      # a rate limit or an outage of the repository outlasts a quick repeat
      sleep $((retry * 45))
      build_rc=0
      "${build_cmd[@]}" || build_rc=$?
    done
  fi
  expected=$(expected_status_for "$test_name")
  exp_msg=$(expected_message_for "$test_name")

  test_failed=0
  message_found=0
  utp_error_found=0
  utp_any_signal=0

  if [ -n "$exp_msg" ]; then
    while IFS= read -r log_file; do
      if [ -z "$log_file" ]; then
        continue
      fi
      if grep -qi -- "$exp_msg" "$log_file" 2>/dev/null; then
        message_found=1
        break
      fi
    done < <(find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "*${test_name}*.log")
  fi

  # UTP: severity rules differ for warning-only scenarios vs everything else.
  while IFS= read -r utp_file; do
    if [ -z "$utp_file" ]; then
      continue
    fi
    if utp_signals_failure_for_expected_success "$test_name" "$utp_file"; then
      utp_error_found=1
      break
    fi
  done < <(find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "*${test_name}*-utp-json.log")

  while IFS= read -r utp_file; do
    if [ -z "$utp_file" ]; then
      continue
    fi
    if utp_signals_any_severity_problem "$utp_file"; then
      utp_any_signal=1
      break
    fi
  done < <(find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "*${test_name}*-utp-json.log")

  if [ "$expected" -eq 0 ]; then
    if [ "$validate_rc" -ne 0 ] || [ "$build_rc" -ne 0 ]; then
      echo "::error::Test $test_name was expected to succeed but failed (validate_rc=$validate_rc, build_rc=$build_rc)"
      test_failed=1
    fi
    if [ "$utp_error_found" -eq 1 ]; then
      echo "::error::Test $test_name produced UTP errors but was expected to succeed"
      test_failed=1
    fi
    if [ -n "$exp_msg" ] && [ "$message_found" -eq 0 ]; then
      echo "::error::Test $test_name did not emit expected message '$exp_msg'"
      test_failed=1
    fi
  else
    if [ "$validate_rc" -ne 0 ] || [ "$build_rc" -ne 0 ] || [ "$message_found" -eq 1 ] || [ "$utp_any_signal" -eq 1 ]; then
      : # Expected failure observed
    else
      echo "::error::Test $test_name was expected to fail but succeeded"
      test_failed=1
    fi

    # Only insist on the expected message if both invocations claimed success.
    if [ -n "$exp_msg" ] && [ "$message_found" -eq 0 ] && [ "$validate_rc" -eq 0 ] && [ "$build_rc" -eq 0 ]; then
      echo "::error::Test $test_name did not emit expected message '$exp_msg'"
      test_failed=1
    fi
  fi

  if [ "$test_failed" -eq 0 ]; then
    echo "::notice::Test $test_name behaved as expected (validate_rc=$validate_rc, build_rc=$build_rc)"
  else
    failures=$((failures+1))
  fi

  test_artifacts="$GITHUB_WORKSPACE/utp-artifacts/$test_name"
  mkdir -p "$test_artifacts"
  logs_dir="$UNITY_PROJECT_PATH/Builds/Logs"
  utp_pattern="*${test_name}*-utp-json.log"
  # Primary: project Builds/Logs; fallback: workspace (e.g. alternate log roots). Exclude staging and .git.
  {
    if [ -d "$logs_dir" ]; then
      find "$logs_dir" -maxdepth 1 -type f -name "$utp_pattern" -print
    fi
    if [ -n "${GITHUB_WORKSPACE:-}" ] && [ -d "$GITHUB_WORKSPACE" ]; then
      find "$GITHUB_WORKSPACE" \( -path '*/utp-artifacts/*' -o -path '*/.git/*' \) -prune -o -type f -name "$utp_pattern" -print 2>/dev/null
    fi
  } | sort -u | while IFS= read -r utp_src; do
    [ -z "$utp_src" ] && continue
    dest_file="$test_artifacts/$(basename "$utp_src")"
    if [ ! -f "$dest_file" ]; then
      cp "$utp_src" "$dest_file" || true
    fi
  done || true
  # Copy test results XML when present (Edit/Play mode) for later analysis
  if nunit_copy="$(find_nunit_results_xml "$test_name")" && [ -n "$nunit_copy" ] && [ -f "$nunit_copy" ]; then
    cp "$nunit_copy" "$test_artifacts/" || true
  fi
  # Copy all Unity Editor/Player logs for this scenario
  find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name "*${test_name}*.log" -exec cp {} "$test_artifacts/" \; 2>/dev/null || true

done

if [ "$scenarios_run" -eq 0 ]; then
  echo "::error::No UTP scenarios were executed (harness aborted or empty selection)"
  exit 1
fi

utp_log_count=0
if [ -d "$UNITY_PROJECT_PATH/Builds/Logs" ]; then
  utp_log_count=$(find "$UNITY_PROJECT_PATH/Builds/Logs" -maxdepth 1 -type f -name '*-utp-json.log' 2>/dev/null | wc -l | tr -d ' ')
fi
if [ "${utp_log_count:-0}" -eq 0 ] && [ -d "${GITHUB_WORKSPACE:-}/utp-artifacts" ]; then
  utp_log_count=$(find "$GITHUB_WORKSPACE/utp-artifacts" -type f -name '*-utp-json.log' 2>/dev/null | wc -l | tr -d ' ')
fi
if [ "${utp_log_count:-0}" -eq 0 ]; then
  echo "::error::No *-utp-json.log artifacts were produced after ${scenarios_run} scenario(s) — treating as harness failure"
  exit 1
fi

if [ "$failures" -gt 0 ]; then
  echo "::error::One or more tests did not meet expectations ($failures)"
  exit 1
fi

exit 0
