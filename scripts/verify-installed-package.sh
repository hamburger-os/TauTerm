#!/usr/bin/env bash
# Package-level verification of the Linux installers (deb, rpm, AppImage) on a GitHub-hosted
# Ubuntu runner under Xvfb.
#
# The workflow builds the real bundles with the release build commands, stages them with
# scripts/stage-release.js, then invokes this script inside `xvfb-run`. It installs the previous
# published deb/rpm first and upgrades to the current build, launches the installed app, checks
# the startup banner in the application's own logs (via
# `node scripts/verify-installed-package.mjs verify-logs`), asserts a visible main window with
# xwininfo, then removes the package and verifies the package-owned files are gone.
#
# Linux package removal (dpkg -r / rpm -e) does not run any TauTerm cleanup hook and must not
# delete user data: the harness asserts that the XDG user-data directories survive package
# removal, records them as retained evidence, and only then removes the TauTerm-owned directories
# so the runner and the next package scenario start clean.
#
# udev rules: if the deb/rpm ships files under /lib/udev/rules.d or /usr/lib/udev/rules.d, they
# must be present while installed and removed on uninstall. Packages that ship none record that as
# evidence (the conditional check stays armed for when the payload adds rules).
#
# Refuses to run unless TAUTERM_PACKAGE_VERIFY=1 AND GITHUB_ACTIONS=true: it installs/removes
# system packages through sudo. NEVER run it on a developer machine.
#
# Usage:
#   xvfb-run -a -s "-screen 0 1440x900x24" bash scripts/verify-installed-package.sh \
#     --deb <current.deb> --rpm <current.rpm> --appimage <current.AppImage> \
#     --previous-deb <previous.deb> --previous-rpm <previous.rpm> \
#     --current-version X.Y.Z --previous-version X.Y.Z --evidence-dir <dir>

set -euo pipefail

if [[ "${TAUTERM_PACKAGE_VERIFY:-}" != "1" || "${GITHUB_ACTIONS:-}" != "true" ]]; then
  echo 'Refusing to run the Linux install lifecycle outside a GitHub-hosted runner. This script installs and removes system packages through sudo. Set TAUTERM_PACKAGE_VERIFY=1 only inside the hosted workflow.' >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
NODE_SCRIPT="$REPO_ROOT/scripts/verify-installed-package.mjs"

DEB=""
RPM=""
APPIMAGE=""
PREV_DEB=""
PREV_RPM=""
CURRENT_VERSION=""
PREVIOUS_VERSION=""
EVIDENCE_DIR=""

while (($#)); do
  case "$1" in
    --deb) DEB="$2"; shift 2 ;;
    --rpm) RPM="$2"; shift 2 ;;
    --appimage) APPIMAGE="$2"; shift 2 ;;
    --previous-deb) PREV_DEB="$2"; shift 2 ;;
    --previous-rpm) PREV_RPM="$2"; shift 2 ;;
    --current-version) CURRENT_VERSION="$2"; shift 2 ;;
    --previous-version) PREVIOUS_VERSION="$2"; shift 2 ;;
    --evidence-dir) EVIDENCE_DIR="$2"; shift 2 ;;
    --repo-root) REPO_ROOT="$2"; shift 2 ;;
    -h|--help)
      sed -n 's/^# \{0,1\}//p' "$0" | sed -n '1,40p'
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

for required in DEB RPM APPIMAGE PREV_DEB PREV_RPM CURRENT_VERSION PREVIOUS_VERSION EVIDENCE_DIR; do
  if [[ -z "${!required}" ]]; then
    echo "--${required//_/-} is required" >&2
    exit 2
  fi
done
if [[ ! "$CURRENT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]] || [[ ! "$PREVIOUS_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]]; then
  echo "Versions must be X.Y.Z release versions: current=$CURRENT_VERSION previous=$PREVIOUS_VERSION" >&2
  exit 2
fi
if [[ "$CURRENT_VERSION" == "$PREVIOUS_VERSION" ]]; then
  echo 'The upgrade baseline must be older than the current version.' >&2
  exit 2
fi

mkdir -p -- "$EVIDENCE_DIR"
EVIDENCE_DIR="$(cd -- "$EVIDENCE_DIR" && pwd)"
DEB="$(realpath -- "$DEB")"
RPM="$(realpath -- "$RPM")"
APPIMAGE="$(realpath -- "$APPIMAGE")"
PREV_DEB="$(realpath -- "$PREV_DEB")"
PREV_RPM="$(realpath -- "$PREV_RPM")"
REPO_ROOT="$(cd -- "$REPO_ROOT" && pwd)"
NODE_SCRIPT="$REPO_ROOT/scripts/verify-installed-package.mjs"

CHECKS_FILE="$EVIDENCE_DIR/checks.tsv"
VERIFY_LOG="$EVIDENCE_DIR/verify.log"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tauterm-linux-verify.XXXXXX")"
APP_PID=""
APP_LABEL=""
DEB_PACKAGE="tau-term"
RPM_PACKAGE="tau-term"
PASS_COUNT=0
FAIL_COUNT=0
INFO_COUNT=0

XDG_CONFIG_BASE="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_DATA_BASE="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CACHE_BASE="${XDG_CACHE_HOME:-$HOME/.cache}"
LOG_DIR_USER="$XDG_DATA_BASE/com.tauterm.desktop/logs"
CRASH_DIR="$XDG_DATA_BASE/TauTerm/crash"
TMP_ROOT="${TMPDIR:-/tmp}"

: > "$CHECKS_FILE"
: > "$VERIFY_LOG"

log() {
  printf '%s\n' "$*" >> "$VERIFY_LOG"
  printf '%s\n' "$*"
}

record_check() {
  local status="$1" name="$2" detail="${3:-}"
  name="${name//$'\t'/ }"; name="${name//$'\r'/ }"; name="${name//$'\n'/ }"
  detail="${detail//$'\t'/ }"; detail="${detail//$'\r'/ }"; detail="${detail//$'\n'/ }"
  printf '%s\t%s\t%s\n' "$status" "$name" "$detail" >> "$CHECKS_FILE"
  case "$status" in
    pass) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    fail) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    info) INFO_COUNT=$((INFO_COUNT + 1)) ;;
  esac
  local upper
  upper="$(printf '%s' "$status" | tr '[:lower:]' '[:upper:]')"
  log "[$upper] $name${detail:+ - $detail}"
}
pass() { record_check pass "$@"; }
info() { record_check info "$@"; }
fail() {
  record_check fail "$@"
  exit 1
}
# expect <check name> <detail> <command...>: pass when the command exits 0, otherwise record the
# failure and stop. Runs inside `if`, so the caller's `set -e` never turns an assertion into a
# silent abort.
expect() {
  local name="$1" detail="$2"
  shift 2
  if "$@"; then
    pass "$name" "$detail"
  else
    fail "$name" "$detail"
  fi
}
# expect_run <check name> <log file> <command...>: run a mutating command, keep its full output as
# evidence and fail closed on a non-zero exit.
expect_run() {
  local name="$1" logfile="$2"
  shift 2
  local status=0
  "$@" >"$logfile" 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then
    log "--- tail of $logfile ---"
    tail -n 25 "$logfile" >> "$VERIFY_LOG" 2>/dev/null || :
    fail "$name" "exit=$status (see $(basename "$logfile"))"
  fi
  pass "$name" "$(basename "$logfile")"
}
section() {
  log ''
  log "=== $* ==="
}
as_root() {
  if [[ "${EUID}" -eq 0 ]]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

linux_user_dirs() {
  printf '%s\n' \
    "$XDG_CONFIG_BASE/com.tauterm.desktop" \
    "$XDG_DATA_BASE/com.tauterm.desktop" \
    "$XDG_DATA_BASE/TauTerm" \
    "$XDG_DATA_BASE/tauterm" \
    "$XDG_CACHE_BASE/com.tauterm.desktop" \
    "$XDG_CACHE_BASE/tauterm"
}
safe_remove_user_dir() {
  local path="$1"
  if [[ -z "$HOME" || "$path" != "$HOME/"* ]]; then
    echo "Refusing to remove a path outside HOME: $path" >&2
    return 1
  fi
  rm -rf -- "$path"
}
remove_user_data() {
  local dir
  while IFS= read -r dir; do
    if [[ -n "$dir" && ( -e "$dir" || -L "$dir" ) ]]; then
      safe_remove_user_dir "$dir"
    fi
  done < <(linux_user_dirs)
  rm -rf -- "$TMP_ROOT/TauTerm"
}
user_data_present() {
  local dir
  while IFS= read -r dir; do
    if [[ -n "$dir" && -e "$dir" ]]; then
      return 0
    fi
  done < <(linux_user_dirs)
  return 1
}
assert_no_user_data() {
  local label="$1"
  if user_data_present; then
    fail "$label: TauTerm user data directories are absent" "$(linux_user_dirs | while IFS= read -r d; do [[ -e "$d" ]] && printf '%s ' "$d"; done)"
  fi
  pass "$label: TauTerm user data directories are absent"
}

appimage_extract_dirs() {
  find "$TMP_ROOT" -maxdepth 1 -type d -name 'appimage_extracted_*' 2>/dev/null | sort
}

process_exited() {
  local pid="$1" state
  if ! state=$(ps -o stat= -p "$pid" 2>/dev/null); then
    return 0
  fi
  state="${state// /}"
  [[ "$state" == Z* || "$state" == X* ]]
}

cleanup_runner() {
  if [[ -n "$APP_PID" ]]; then
    if ! process_exited "$APP_PID"; then
      kill -TERM "$APP_PID" 2>/dev/null
      for _ in $(seq 1 10); do
        process_exited "$APP_PID" && break
        sleep 0.5
      done
      if ! process_exited "$APP_PID"; then kill -KILL "$APP_PID" 2>/dev/null; fi
    fi
    wait "$APP_PID" 2>/dev/null
    APP_PID=""
  fi
  if pgrep -x tauterm >/dev/null 2>&1; then
    log "Cleanup: terminating leftover tauterm process(es): $(pgrep -a -x tauterm | tr '\n' ' ')"
    pkill -TERM -x tauterm 2>/dev/null
    sleep 1
    if pgrep -x tauterm >/dev/null 2>&1; then pkill -KILL -x tauterm 2>/dev/null; fi
  fi
  # A failed scenario may still have a package registered; remove only the test packages.
  if dpkg-query -W -f='${Status}' "$DEB_PACKAGE" 2>/dev/null | grep -q 'install ok installed'; then
    log "Cleanup: removing package $DEB_PACKAGE left installed by a failed scenario."
    as_root dpkg -r "$DEB_PACKAGE" >/dev/null 2>&1 || :
  fi
  if as_root rpm -q "$RPM_PACKAGE" >/dev/null 2>&1; then
    log "Cleanup: removing package $RPM_PACKAGE left installed by a failed scenario."
    as_root rpm -e "$RPM_PACKAGE" >/dev/null 2>&1 || :
  fi
  if ! remove_user_data; then
    log 'Cleanup: could not remove every TauTerm user data directory.'
  fi
}

finish() {
  local code=$?
  trap - EXIT
  set +e
  cleanup_runner
  local summary_output summary_status=0
  summary_output="$(node "$NODE_SCRIPT" summarize --platform linux --checks-file "$CHECKS_FILE" --json-out "$EVIDENCE_DIR/summary.json" 2>&1)" || summary_status=$?
  if [[ -n "$summary_output" ]]; then
    printf '%s\n' "$summary_output" | tee -a "$VERIFY_LOG"
  fi
  if [[ "$summary_status" -ne 0 && "$code" -eq 0 ]]; then
    code=1
    log 'Summary generation failed; treating the verification as failed.'
  fi
  if [[ "$code" -ne 0 && "$FAIL_COUNT" -eq 0 ]]; then
    # Unexpected abort (command failure) without a recorded assertion: keep evidence honest.
    printf 'fail\tscript aborted before recording an assertion exit=%s\tsee verify.log\n' "$code" >> "$CHECKS_FILE"
    node "$NODE_SCRIPT" summarize --platform linux --checks-file "$CHECKS_FILE" --json-out "$EVIDENCE_DIR/summary.json" >/dev/null 2>&1
  fi
  rm -rf -- "$WORK_DIR"
  exit "$code"
}
trap finish EXIT

# ── Shared assertions ─────────────────────────────────────────────────────────────────────────

assert_clean_baseline() {
  local stage="$1" probe
  if dpkg-query -W -f='${Status}' "$DEB_PACKAGE" >/dev/null 2>&1; then
    fail "baseline ($stage): deb package $DEB_PACKAGE is not installed" "dpkg-query found it installed"
  fi
  pass "baseline ($stage): deb package $DEB_PACKAGE is not installed"
  if as_root rpm -q "$RPM_PACKAGE" >/dev/null 2>&1; then
    fail "baseline ($stage): rpm package $RPM_PACKAGE is not installed" "rpm -q found it installed"
  fi
  pass "baseline ($stage): rpm package $RPM_PACKAGE is not installed"
  expect "baseline ($stage): /usr/bin/tauterm is absent" "/usr/bin/tauterm" test ! -e /usr/bin/tauterm
  expect "baseline ($stage): /usr/bin/tauterm-service is absent" "" test ! -e /usr/bin/tauterm-service
  expect "baseline ($stage): /usr/bin/tauterm-trdp-bridge is absent" "" test ! -e /usr/bin/tauterm-trdp-bridge
  expect "baseline ($stage): desktop entry is absent" "" test ! -e /usr/share/applications/TauTerm.desktop
  expect "baseline ($stage): icon is absent" "" test ! -e /usr/share/icons/hicolor/256x256/apps/tauterm.png
  expect "baseline ($stage): /usr/lib/TauTerm is absent" "" test ! -e /usr/lib/TauTerm
  local dir
  while IFS= read -r dir; do
    if [[ -n "$dir" && -e "$dir" ]]; then
      info "baseline ($stage): removing pre-existing TauTerm test user data" "$dir"
      safe_remove_user_dir "$dir"
    fi
  done < <(linux_user_dirs)
  assert_no_user_data "baseline ($stage)"
}

assert_linux_files_installed() {
  local label="$1"
  expect "$label: /usr/bin/tauterm is installed and executable" "/usr/bin/tauterm" test -x /usr/bin/tauterm
  expect "$label: /usr/bin/tauterm-service is installed and executable" "" test -x /usr/bin/tauterm-service
  expect "$label: /usr/bin/tauterm-trdp-bridge is installed and executable" "" test -x /usr/bin/tauterm-trdp-bridge
  expect "$label: desktop entry is installed" "" test -f /usr/share/applications/TauTerm.desktop
  expect "$label: hicolor icon is installed" "" test -f /usr/share/icons/hicolor/256x256/apps/tauterm.png
  expect "$label: MIT licence is installed" "" test -f /usr/lib/TauTerm/LICENSE-MIT
  expect "$label: Apache licence is installed" "" test -f /usr/lib/TauTerm/LICENSE-APACHE
  expect "$label: third-party notices are installed" "" test -f /usr/lib/TauTerm/THIRD_PARTY_LICENSES.md
  expect "$label: TCNOpen MPL notice is installed" "" test -f /usr/lib/TauTerm/THIRD_PARTY_TCNOPEN_MPL-2.0.txt
  expect "$label: dependency licence notices are installed" "" test -f /usr/lib/TauTerm/THIRD_PARTY_DEPENDENCY_LICENSES.txt
}

assert_linux_files_removed() {
  local label="$1"
  expect "$label: /usr/bin/tauterm is removed" "/usr/bin/tauterm" test ! -e /usr/bin/tauterm
  expect "$label: /usr/bin/tauterm-service is removed" "" test ! -e /usr/bin/tauterm-service
  expect "$label: /usr/bin/tauterm-trdp-bridge is removed" "" test ! -e /usr/bin/tauterm-trdp-bridge
  expect "$label: desktop entry is removed" "" test ! -e /usr/share/applications/TauTerm.desktop
  expect "$label: hicolor icon is removed" "" test ! -e /usr/share/icons/hicolor/256x256/apps/tauterm.png
  expect "$label: /usr/lib/TauTerm licence directory is removed" "" test ! -e /usr/lib/TauTerm
}

# assert_udev_installed <label> <package kind> <absolute rule path>...
assert_udev_installed() {
  local label="$1" kind="$2"
  shift 2
  if [[ "$#" -eq 0 ]]; then
    info "$kind udev rules: none shipped in this package (conditional check not triggered)" "none"
    return 0
  fi
  local rule
  for rule in "$@"; do
    expect "$label: udev rule is installed at $rule" "$rule" test -f "$rule"
    expect "$label: udev rule is world-readable ($rule)" "" test -r "$rule"
  done
}
# assert_udev_removed <label> <package kind> <absolute rule path>...
assert_udev_removed() {
  local label="$1" kind="$2"
  shift 2
  if [[ "$#" -eq 0 ]]; then
    return 0
  fi
  local rule
  for rule in "$@"; do
    expect "$label: udev rule is removed from $rule" "$rule" test ! -e "$rule"
  done
}

assert_launch_created_state() {
  local label="$1"
  expect "launch ($label): crash diagnostics directory was created" "$CRASH_DIR" test -d "$CRASH_DIR"
  local crash_count
  crash_count=$(find "$CRASH_DIR" -mindepth 1 -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')
  expect "launch ($label): crash diagnostics directory is empty after a clean launch" "files=$crash_count" test "$crash_count" -eq 0
  if [[ -d "$LOG_DIR_USER" ]]; then
    info "launch ($label): application logs are in the XDG data directory" "$LOG_DIR_USER"
  else
    info "launch ($label): application logs are written next to the executable" "exe-adjacent logs directory"
  fi
}

assert_user_data_retained() {
  local label="$1"
  local found=""
  local dir
  while IFS= read -r dir; do
    if [[ -n "$dir" && -e "$dir" ]]; then
      found+="$dir "
      info "$label: user data retained after package removal" "$dir"
    fi
  done < <(linux_user_dirs)
  if [[ -z "$found" ]]; then
    fail "$label: Linux package removal leaves TauTerm user data directories in place" "no user data directory was found after removal"
  fi
  pass "$label: Linux package removal leaves TauTerm user data directories in place (no postrm hook)" "${found% }"
  expect "$label: crash directory survives package removal" "$CRASH_DIR" test -d "$CRASH_DIR"
  info "$label: harness is about to remove TauTerm-owned user data for runner hygiene and the next package scenario" "${found% }"
  remove_user_data
  assert_no_user_data "$label cleanup"
}

# ── Window + launch verification ─────────────────────────────────────────────────────────────

find_visible_window() {
  local tree ids id state
  if ! tree=$(xwininfo -root -tree 2>/dev/null); then
    return 1
  fi
  ids=$(printf '%s\n' "$tree" | awk '/"TauTerm":/ {print $1}')
  for id in $ids; do
    if ! state=$(xwininfo -id "$id" 2>/dev/null); then
      continue
    fi
    if printf '%s\n' "$state" | grep -q 'Map State: IsViewable'; then
      printf '%s\n' "$id"
      return 0
    fi
  done
  return 1
}

wait_for_window() {
  local deadline=$((SECONDS + 60)) window_id
  while ((SECONDS < deadline)); do
    if [[ -n "$APP_PID" ]] && process_exited "$APP_PID"; then
      return 2
    fi
    if window_id=$(find_visible_window); then
      printf '%s\n' "$window_id"
      return 0
    fi
    sleep 0.5
  done
  return 1
}

# launch_and_verify_app <label> <executable>
launch_and_verify_app() {
  local label="$1" exe="$2"
  local stdout="$EVIDENCE_DIR/app-$label.stdout.txt"
  local stderr="$EVIDENCE_DIR/app-$label.stderr.txt"
  local launch_ms
  launch_ms="$(date +%s%3N)"
  APP_LABEL="$label"
  "$exe" >"$stdout" 2>"$stderr" &
  APP_PID=$!
  log "Launched $exe as PID $APP_PID (label $label, epoch $launch_ms ms)."

  local window_id="" window_status=0
  window_id="$(wait_for_window)" || window_status=$?
  if [[ "$window_status" -eq 2 ]]; then
    fail "TauTerm process stays alive until its main window appears ($label)" "process exited early; stderr: $(tail -c 800 "$stderr" 2>/dev/null | tr '\n' ' ')"
  fi
  if [[ "$window_status" -ne 0 || -z "$window_id" ]]; then
    fail "TauTerm main window is visible under Xvfb ($label)" "no viewable TauTerm window within 60s; stderr: $(tail -c 800 "$stderr" 2>/dev/null | tr '\n' ' ')"
  fi
  pass "TauTerm main window is visible under Xvfb ($label)" "window=$window_id"

  local window_info="" width="" height=""
  if ! window_info=$(xwininfo -id "$window_id" 2>/dev/null); then
    window_info=""
  fi
  width=$(printf '%s\n' "$window_info" | awk '/Width:/ {print $2; exit}')
  height=$(printf '%s\n' "$window_info" | awk '/Height:/ {print $2; exit}')
  if [[ ! "${width:-}" =~ ^[0-9]+$ || ! "${height:-}" =~ ^[0-9]+$ ]]; then
    fail "main window geometry is readable ($label)" "width=${width:-?} height=${height:-?}"
  fi
  if ((width >= 800 && height >= 600)); then
    pass "main window geometry is at least 800x600 ($label)" "${width}x${height}"
  else
    fail "main window geometry is at least 800x600 ($label)" "${width}x${height}"
  fi
  info "main window evidence ($label)" "xwininfo -id $window_id -> ${width}x${height} Map State: IsViewable"

  local exe_real exe_dir
  if ! exe_real=$(readlink -f "/proc/$APP_PID/exe" 2>/dev/null); then
    exe_real="$exe"
  fi
  exe_dir="$(dirname -- "$exe_real")"
  info "launched executable ($label)" "$exe_real"
  local -a log_dirs=("$exe_dir/logs" "$LOG_DIR_USER")
  local -a node_args=(
    verify-logs
    --expected-version "$CURRENT_VERSION"
    --wait-seconds 45
    --settle-seconds 3
    --newer-than "$launch_ms"
    --crash-dir "$CRASH_DIR"
    --json-out "$EVIDENCE_DIR/logs-$label.json"
    --label "$label"
    --extra-file "$stdout"
    --extra-file "$stderr"
  )
  local dir
  for dir in "${log_dirs[@]}"; do node_args+=(--log-dir "$dir"); done
  local log_status=0 log_output=""
  log_output="$(node "$NODE_SCRIPT" "${node_args[@]}" 2>&1)" || log_status=$?
  local line
  while IFS= read -r line; do
    if [[ -n "$line" ]]; then log "  $line"; fi
  done <<< "$log_output"
  if [[ "$log_status" -ne 0 ]]; then
    fail "application logs report version $CURRENT_VERSION with no crash/fatal/panic markers or crash artifacts ($label)" "verify-logs exit=$log_status"
  fi
  pass "application logs report version $CURRENT_VERSION with no crash/fatal/panic markers or crash artifacts ($label)" "banner/version/clean-log checks passed"

  local logs_target="$EVIDENCE_DIR/app-logs-$label" copied=0 file
  mkdir -p -- "$logs_target"
  for dir in "${log_dirs[@]}"; do
    if [[ ! -d "$dir" ]]; then continue; fi
    shopt -s nullglob
    for file in "$dir"/TauTerm_*.log; do
      cp -p -- "$file" "$logs_target/"
      copied=$((copied + 1))
    done
    shopt -u nullglob
  done
  if ((copied > 0)); then
    pass "captured application log file(s) for evidence ($label)" "copied=$copied"
  else
    fail "captured application log file(s) for evidence ($label)" "no TauTerm_*.log files copied from ${log_dirs[*]}"
  fi

  expect "TauTerm process is still alive after startup verification ($label)" "pid=$APP_PID" kill -0 "$APP_PID"

  if [[ "$label" == "appimage" ]]; then
    # The AppImage runtime/AppRun wrapper is not the process that owns the window; SIGTERM to the
    # wrapper alone left the real tauterm child running. Signal the window owner instead, and
    # fall back to the process name when _NET_WM_PID is unavailable.
    local wm_pid=""
    wm_pid="$(xprop -id "$window_id" _NET_WM_PID 2>/dev/null | sed -n 's/.*= //p' | tr -d ' ' || true)"
    if [[ "$wm_pid" =~ ^[0-9]+$ ]] && kill -0 "$wm_pid" 2>/dev/null; then
      info "AppImage: window-owner process" "pid=$wm_pid (launcher pid=$APP_PID)"
      kill -TERM "$wm_pid" 2>/dev/null || true
    else
      info "AppImage: window-owner PID unavailable" "sending SIGTERM to all tauterm processes"
      pkill -TERM -x tauterm 2>/dev/null || true
    fi
  else
    kill -TERM "$APP_PID"
  fi
  local stopped=0
  for _ in $(seq 1 40); do
    if process_exited "$APP_PID"; then
      stopped=1
      break
    fi
    if [[ "$label" == "appimage" ]] && ! pgrep -x tauterm >/dev/null 2>&1; then
      stopped=1
      break
    fi
    sleep 0.5
  done
  if [[ "$stopped" -eq 0 ]]; then
    fail "TauTerm exits within 20s of SIGTERM ($label)" "pid=$APP_PID still alive"
  fi
  if [[ "$label" == "appimage" ]] && ! process_exited "$APP_PID"; then
    # The app is gone; give the launcher wrapper a moment to observe it, then stop the wrapper.
    for _ in $(seq 1 10); do
      process_exited "$APP_PID" && break
      sleep 0.2
    done
    process_exited "$APP_PID" || kill -TERM "$APP_PID" 2>/dev/null || true
  fi
  local exit_status=0
  wait "$APP_PID" || exit_status=$?
  APP_PID=""

  local clean=0
  for _ in $(seq 1 20); do
    if ! pgrep -x tauterm >/dev/null 2>&1; then
      clean=1
      break
    fi
    sleep 0.5
  done
  if [[ "$clean" -eq 0 ]]; then
    fail "no tauterm process remains after exit ($label)" "$(pgrep -a -x tauterm | tr '\n' ' ')"
  fi
  APP_LABEL=""
  pass "TauTerm exits on SIGTERM and no process remains ($label)" "exit_status=$exit_status"
}

# ── deb ──────────────────────────────────────────────────────────────────────────────────────

run_deb_scenario() {
  section "deb: install previous $PREVIOUS_VERSION, upgrade to $CURRENT_VERSION, launch, uninstall"
  assert_clean_baseline 'deb'

  local deb_pkg deb_version deb_arch
  deb_pkg="$(dpkg-deb -f "$DEB" Package)"
  deb_version="$(dpkg-deb -f "$DEB" Version)"
  deb_arch="$(dpkg-deb -f "$DEB" Architecture)"
  expect "deb: package name is $DEB_PACKAGE" "$deb_pkg" test "$deb_pkg" = "$DEB_PACKAGE"
  expect "deb: control Version matches $CURRENT_VERSION" "$deb_version" test "$deb_version" = "$CURRENT_VERSION"
  expect "deb: Architecture is amd64" "$deb_arch" test "$deb_arch" = "amd64"
  DEB_PACKAGE="$deb_pkg"

  local -a udev_rules=() rel
  while IFS= read -r rel; do
    if [[ -n "$rel" ]]; then udev_rules+=("/${rel#./}"); fi
  done < <(dpkg-deb --fsys-tarfile "$DEB" | tar -tf - | grep -E '^\./(usr/)?lib/udev/rules\.d/.*\.rules$')
  info "deb: udev rule payload discovered" "${udev_rules[*]:-none}"

  local previous_deb_version
  previous_deb_version="$(dpkg-deb -f "$PREV_DEB" Version)"
  expect "deb: previous baseline control Version matches $PREVIOUS_VERSION" "$previous_deb_version" test "$previous_deb_version" = "$PREVIOUS_VERSION"
  expect "deb: previous baseline Architecture is amd64" "$(dpkg-deb -f "$PREV_DEB" Architecture)" test "$(dpkg-deb -f "$PREV_DEB" Architecture)" = "amd64"

  expect_run_deb_install 'deb-previous-install' "$PREV_DEB"
  local installed_info=""
  if ! installed_info=$(dpkg-query -W -f='${Status}|${Version}' "$DEB_PACKAGE" 2>/dev/null); then
    installed_info=""
  fi
  expect "deb: previous release $PREVIOUS_VERSION is installed before the upgrade" "$installed_info" test "$installed_info" = "install ok installed|$PREVIOUS_VERSION"
  assert_linux_files_installed 'deb-previous-install'

  expect_run_deb_install 'deb-upgrade-install' "$DEB"
  installed_info=""
  if ! installed_info=$(dpkg-query -W -f='${Status}|${Version}' "$DEB_PACKAGE" 2>/dev/null); then
    installed_info=""
  fi
  expect "deb: upgrade installs version $CURRENT_VERSION over $PREVIOUS_VERSION" "$installed_info" test "$installed_info" = "install ok installed|$CURRENT_VERSION"
  assert_linux_files_installed 'deb-upgrade-install'
  assert_udev_installed 'deb-upgrade-install' 'deb' "${udev_rules[@]}"

  launch_and_verify_app 'deb' '/usr/bin/tauterm'
  assert_launch_created_state 'deb'

  expect_run "deb: uninstall (dpkg -r) exits 0" "$EVIDENCE_DIR/uninstall-deb.log" as_root dpkg -r "$DEB_PACKAGE"
  if dpkg-query -W -f='${Status}' "$DEB_PACKAGE" >/dev/null 2>&1; then
    fail "deb: package registration is removed after uninstall" "dpkg-query still finds $DEB_PACKAGE"
  fi
  pass "deb: package registration is removed after uninstall"
  assert_linux_files_removed 'deb-uninstall'
  assert_udev_removed 'deb-uninstall' 'deb' "${udev_rules[@]}"
  expect "deb: no tauterm process remains after uninstall" "$(pgrep -a -x tauterm | tr '\n' ' ')" bash -c '! pgrep -x tauterm >/dev/null 2>&1'
  assert_user_data_retained 'deb-uninstall'
  assert_clean_baseline 'deb-cleanup'
  log 'deb scenario passed.'
}

expect_run_deb_install() {
  local label="$1" file="$2"
  local logfile="$EVIDENCE_DIR/install-$label.log"
  local status=0
  as_root env DEBIAN_FRONTEND=noninteractive dpkg -i "$file" >"$logfile" 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then
    log "--- tail of $logfile ---"
    tail -n 25 "$logfile" >> "$VERIFY_LOG" 2>/dev/null || :
    fail "deb: dpkg -i exits 0 ($label)" "exit=$status (see $(basename "$logfile"))"
  fi
  pass "deb: dpkg -i exits 0 ($label)" "$(basename "$file")"
}

# ── rpm ──────────────────────────────────────────────────────────────────────────────────────

run_rpm_scenario() {
  section "rpm: install previous $PREVIOUS_VERSION, upgrade to $CURRENT_VERSION, launch, uninstall"
  assert_clean_baseline 'rpm'

  local rpm_name rpm_version rpm_release rpm_arch
  rpm_name="$(rpm -qp --qf '%{NAME}' "$RPM")"
  rpm_version="$(rpm -qp --qf '%{VERSION}' "$RPM")"
  rpm_release="$(rpm -qp --qf '%{RELEASE}' "$RPM")"
  rpm_arch="$(rpm -qp --qf '%{ARCH}' "$RPM")"
  expect "rpm: package name is $RPM_PACKAGE" "$rpm_name" test "$rpm_name" = "$RPM_PACKAGE"
  expect "rpm: VERSION matches $CURRENT_VERSION" "$rpm_version" test "$rpm_version" = "$CURRENT_VERSION"
  expect "rpm: ARCH is x86_64" "$rpm_arch" test "$rpm_arch" = "x86_64"
  info "rpm: package NEVRA" "$rpm_name-$rpm_version-$rpm_release.$rpm_arch"
  RPM_PACKAGE="$rpm_name"

  local -a udev_rules=() rel
  while IFS= read -r rel; do
    if [[ -n "$rel" ]]; then udev_rules+=("$rel"); fi
  done < <(rpm -qpl "$RPM" | grep -E '^(/usr)?/lib/udev/rules\.d/.*\.rules$')
  info "rpm: udev rule payload discovered" "${udev_rules[*]:-none}"

  local previous_rpm_version
  previous_rpm_version="$(rpm -qp --qf '%{VERSION}' "$PREV_RPM")"
  expect "rpm: previous baseline VERSION matches $PREVIOUS_VERSION" "$previous_rpm_version" test "$previous_rpm_version" = "$PREVIOUS_VERSION"

  # Ubuntu's rpm tooling has no dependency database for the system webkit/gtk libraries, so
  # dependency resolution is not verifiable on this runner; --nodeps installs the exact payload.
  info "rpm: installing with --nodeps" "Ubuntu runner has no rpm dependency database for system libraries; dependency resolution is not covered here"
  expect_run_rpm 'rpm-previous-install' "$PREV_RPM"
  local installed_version=""
  if ! installed_version=$(as_root rpm -q --qf '%{VERSION}' "$RPM_PACKAGE" 2>/dev/null); then
    installed_version=""
  fi
  expect "rpm: previous release $PREVIOUS_VERSION is installed before the upgrade" "$installed_version" test "$installed_version" = "$PREVIOUS_VERSION"
  assert_linux_files_installed 'rpm-previous-install'

  expect_run_rpm 'rpm-upgrade-install' "$RPM"
  installed_version=""
  if ! installed_version=$(as_root rpm -q --qf '%{VERSION}' "$RPM_PACKAGE" 2>/dev/null); then
    installed_version=""
  fi
  expect "rpm: upgrade installs version $CURRENT_VERSION over $PREVIOUS_VERSION" "$installed_version" test "$installed_version" = "$CURRENT_VERSION"
  assert_linux_files_installed 'rpm-upgrade-install'
  assert_udev_installed 'rpm-upgrade-install' 'rpm' "${udev_rules[@]}"

  launch_and_verify_app 'rpm' '/usr/bin/tauterm'
  assert_launch_created_state 'rpm'

  expect_run "rpm: uninstall (rpm -e) exits 0" "$EVIDENCE_DIR/uninstall-rpm.log" as_root rpm -e "$RPM_PACKAGE"
  if as_root rpm -q "$RPM_PACKAGE" >/dev/null 2>&1; then
    fail "rpm: package registration is removed after uninstall" "rpm -q still finds $RPM_PACKAGE"
  fi
  pass "rpm: package registration is removed after uninstall"
  assert_linux_files_removed 'rpm-uninstall'
  assert_udev_removed 'rpm-uninstall' 'rpm' "${udev_rules[@]}"
  expect "rpm: no tauterm process remains after uninstall" "$(pgrep -a -x tauterm | tr '\n' ' ')" bash -c '! pgrep -x tauterm >/dev/null 2>&1'
  assert_user_data_retained 'rpm-uninstall'
  assert_clean_baseline 'rpm-cleanup'
  log 'rpm scenario passed.'
}

expect_run_rpm() {
  local label="$1" file="$2"
  local logfile="$EVIDENCE_DIR/install-$label.log"
  local status=0
  as_root rpm -Uvh --nodeps "$file" >"$logfile" 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then
    log "--- tail of $logfile ---"
    tail -n 25 "$logfile" >> "$VERIFY_LOG" 2>/dev/null || :
    fail "rpm: rpm -Uvh --nodeps exits 0 ($label)" "exit=$status (see $(basename "$logfile"))"
  fi
  pass "rpm: rpm -Uvh --nodeps exits 0 ($label)" "$(basename "$file")"
}

# ── AppImage ─────────────────────────────────────────────────────────────────────────────────

run_appimage_scenario() {
  section "AppImage: run the packaged AppImage (extract-and-run), launch, verify, remove"
  assert_clean_baseline 'appimage'

  local appimage_name appimage_copy="$WORK_DIR/TauTerm.AppImage"
  appimage_name="$(basename -- "$APPIMAGE")"
  expect "AppImage: file name carries the package version" "$appimage_name" bash -c '[[ "$1" == *"$2"* ]]' _ "$appimage_name" "$CURRENT_VERSION"
  expect "AppImage: artifact is executable" "$APPIMAGE" test -x "$APPIMAGE"
  cp -- "$APPIMAGE" "$appimage_copy"
  chmod +x -- "$appimage_copy"

  local before_dirs after_dirs
  before_dirs="$(appimage_extract_dirs)"

  # Headless runners cannot rely on FUSE, so use the AppImage runtime's documented
  # extract-and-run mode. The real packaged payload is executed; the FUSE mount path is recorded
  # as not exercised instead of being silently assumed.
  info "AppImage: launch mode" "APPIMAGE_EXTRACT_AND_RUN=1 (extract-and-run); FUSE mount path is not exercised on this runner"
  export APPIMAGE_EXTRACT_AND_RUN=1

  launch_and_verify_app 'appimage' "$appimage_copy"

  expect "AppImage: did not install /usr/bin/tauterm" "" test ! -e /usr/bin/tauterm
  expect "AppImage: did not install /usr/bin/tauterm-service" "" test ! -e /usr/bin/tauterm-service
  expect "AppImage: did not install /usr/bin/tauterm-trdp-bridge" "" test ! -e /usr/bin/tauterm-trdp-bridge
  expect "AppImage: did not install a desktop entry" "" test ! -e /usr/share/applications/TauTerm.desktop
  expect "AppImage: did not install /usr/lib/TauTerm" "" test ! -e /usr/lib/TauTerm
  if dpkg-query -W -f='${Status}' "$DEB_PACKAGE" >/dev/null 2>&1; then
    fail "AppImage: no deb package registration was created" "dpkg-query finds $DEB_PACKAGE"
  fi
  pass "AppImage: no deb package registration was created"
  if as_root rpm -q "$RPM_PACKAGE" >/dev/null 2>&1; then
    fail "AppImage: no rpm package registration was created" "rpm -q finds $RPM_PACKAGE"
  fi
  pass "AppImage: no rpm package registration was created"

  assert_launch_created_state 'appimage'

  # AppImage has no installer/uninstaller: removal is deleting the artifact.
  rm -f -- "$appimage_copy"
  expect "AppImage: removing the artifact removes the AppImage" "$appimage_copy" test ! -e "$appimage_copy"
  expect "AppImage: no tauterm process remains after exit" "$(pgrep -a -x tauterm | tr '\n' ' ')" bash -c '! pgrep -x tauterm >/dev/null 2>&1'

  after_dirs="$(appimage_extract_dirs)"
  local dir
  while IFS= read -r dir; do
    if [[ -n "$dir" ]] && ! grep -Fxq -- "$dir" <<< "$before_dirs"; then
      info "AppImage: removing runtime extraction directory left by the test" "$dir"
      rm -rf -- "$dir"
    fi
  done <<< "$after_dirs"
  local leftover=0
  while IFS= read -r dir; do
    if [[ -n "$dir" ]] && ! grep -Fxq -- "$dir" <<< "$before_dirs"; then leftover=1; fi
  done <<< "$(appimage_extract_dirs)"
  expect "AppImage: no AppImage extraction directory from this run remains" "" test "$leftover" -eq 0

  assert_user_data_retained 'appimage-removal'
  assert_clean_baseline 'appimage-cleanup'
  log 'AppImage scenario passed.'
}

# ── Main ─────────────────────────────────────────────────────────────────────────────────────

section 'Environment'
info 'host: platform' "$(uname -srm)"
info 'host: ubuntu' "$( . /etc/os-release; printf '%s %s' "${NAME:-unknown}" "${VERSION_ID:-unknown}" )"
info 'host: user' "$(id -un) (uid=$(id -u))"
if [[ -z "${DISPLAY:-}" ]]; then
  fail 'running under an X display (xvfb-run)' 'DISPLAY is not set'
fi
pass 'running under an X display (xvfb-run)' "DISPLAY=$DISPLAY"
for tool in node dpkg dpkg-deb rpm xwininfo pgrep ps awk grep; do
  expect "required tool is available: $tool" "" command -v "$tool"
done

if [[ ! -f "$NODE_SCRIPT" ]]; then
  fail 'verifier helper script exists' "$NODE_SCRIPT"
fi
local_pkg_version="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "$REPO_ROOT/package.json")"
expect 'CURRENT_VERSION matches package.json version' "$CURRENT_VERSION vs $local_pkg_version" test "$CURRENT_VERSION" = "$local_pkg_version"
for file in DEB RPM APPIMAGE PREV_DEB PREV_RPM; do
  path="${!file}"
  expect "input artifact exists: $file" "$path" test -f "$path"
done

log "TauTerm Linux package verification"
log "Current version: $CURRENT_VERSION; previous published baseline: $PREVIOUS_VERSION"
log "deb=$DEB"
log "rpm=$RPM"
log "appimage=$APPIMAGE"
log "previous deb=$PREV_DEB"
log "previous rpm=$PREV_RPM"

remove_user_data
run_deb_scenario
run_rpm_scenario
run_appimage_scenario

log ''
log "Linux package verification PASSED: $PASS_COUNT pass, $FAIL_COUNT fail, $INFO_COUNT info."
