#!/usr/bin/env bash
# macOS release signing / notarization evidence gate.
#
# This gate never fakes a successful signature. It always runs the real
# codesign and spctl checks against the built .app, records their raw output as
# evidence, and only passes when the observed evidence matches the declared
# MACOS_SIGNING_STATE:
#
#   unsigned  - no Developer ID Application authority and not accepted by
#               Gatekeeper. Tauri may still ad-hoc sign the bundle; an ad-hoc
#               signature is recorded explicitly and does not count as a
#               release signature. codesign --verify may pass for ad-hoc.
#   signed    - codesign --verify --deep --strict passes, a Developer ID
#               Application authority is present, and spctl accepts the app.
#   notarized - signed plus spctl reports a Notarized Developer ID source.
#
# The current TauTerm packages are unsigned at the Apple codesign/notarization
# layer (see docs/community/SUPPORTED_PLATFORMS.md), so the Release workflow
# declares MACOS_SIGNING_STATE=unsigned. Declaring signed or notarized without
# matching evidence fails the job, and an unexpectedly signed bundle fails the
# unsigned declaration instead of silently claiming a state that is no longer
# true.
#
# Environment:
#   MACOS_SIGNING_STATE          required: unsigned | signed | notarized
#   MACOS_APP_PATH               optional: .app path (default TauTerm.app below)
#   MACOS_SIGNING_EVIDENCE_DIR   optional: evidence output dir (default macos-signing-evidence)
#   GITHUB_STEP_SUMMARY          optional: GitHub Actions step summary file
#   GITHUB_SHA / GITHUB_RUN_ID   optional: recorded in the summary
#
# Bash 3.2 compatible (macOS runner default).

set -uo pipefail

EVIDENCE_DIR="${MACOS_SIGNING_EVIDENCE_DIR:-macos-signing-evidence}"
STATE="${MACOS_SIGNING_STATE:-}"
APP_INPUT="${MACOS_APP_PATH:-src-tauri/target/release/bundle/macos/TauTerm.app}"
COMMIT="${GITHUB_SHA:-unknown}"
RUN_ID="${GITHUB_RUN_ID:-local}"
SUMMARY_TARGET="${GITHUB_STEP_SUMMARY:-}"

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)" || exit 2
cd "$ROOT" || exit 2

case "$EVIDENCE_DIR" in
  "" | "/" | "." | ".." | "$ROOT" | "$ROOT/")
    echo "::error::Refusing unsafe MACOS_SIGNING_EVIDENCE_DIR: '$EVIDENCE_DIR'"
    exit 2
    ;;
esac
case "$APP_INPUT" in
  /*) APP_PATH="$APP_INPUT" ;;
  *) APP_PATH="$ROOT/$APP_INPUT" ;;
esac

rm -rf -- "$EVIDENCE_DIR" || {
  echo "::error::Could not reset macOS signing evidence directory: $EVIDENCE_DIR"
  exit 2
}
mkdir -p -- "$EVIDENCE_DIR" || {
  echo "::error::Could not create macOS signing evidence directory: $EVIDENCE_DIR"
  exit 2
}

state_valid=true
case "$STATE" in
  unsigned | signed | notarized) ;;
  *) state_valid=false ;;
esac

app_found=true
if [ ! -d "$APP_PATH" ]; then
  app_found=false
fi

# Run the real commands; never synthesize success or failure output. The
# if/else form captures the status without tripping `set -e` style exits.
verify_out=""
verify_status=0
if verify_out="$(codesign --verify --deep --strict --verbose=2 "$APP_PATH" 2>&1)"; then
  verify_status=0
else
  verify_status=$?
fi

identity_out=""
identity_status=0
if identity_out="$(codesign -dv --verbose=4 "$APP_PATH" 2>&1)"; then
  identity_status=0
else
  identity_status=$?
fi

spctl_out=""
spctl_status=0
if spctl_out="$(spctl -a -vvv "$APP_PATH" 2>&1)"; then
  spctl_status=0
else
  spctl_status=$?
fi

write_evidence() {
  local file="$1"
  local command="$2"
  local status="$3"
  local output="$4"
  {
    printf '$ %s\n\n' "$command"
    if [ -n "$output" ]; then
      printf '%s\n' "$output"
    else
      printf '<no output>\n'
    fi
    printf '\nexit status: %s\n' "$status"
  } > "$EVIDENCE_DIR/$file"
}
write_evidence "codesign-verify.txt" "codesign --verify --deep --strict --verbose=2 \"$APP_PATH\"" "$verify_status" "$verify_out"
write_evidence "codesign-identity.txt" "codesign -dv --verbose=4 \"$APP_PATH\"" "$identity_status" "$identity_out"
write_evidence "spctl.txt" "spctl -a -vvv \"$APP_PATH\"" "$spctl_status" "$spctl_out"

verify_ok=false
if [ "$verify_status" -eq 0 ]; then verify_ok=true; fi

developer_id=false
if printf '%s\n' "$identity_out" | grep -Eq '^Authority=Developer ID Application'; then
  developer_id=true
fi

adhoc=false
if printf '%s\n' "$identity_out" | grep -Eq 'Signature=adhoc|flags=0x2\(adhoc\)'; then
  adhoc=true
fi

spctl_accepted=false
if [ "$spctl_status" -eq 0 ] && printf '%s\n' "$spctl_out" | grep -Eq '(^|: )accepted'; then
  spctl_accepted=true
fi

notarized=false
if printf '%s\n' "$spctl_out" | grep -q 'Notarized Developer ID'; then
  notarized=true
fi

distribution_signed=false
if [ "$verify_ok" = true ] && [ "$developer_id" = true ]; then
  distribution_signed=true
fi

tools_unavailable=false
if [ "$verify_status" -eq 127 ] || [ "$identity_status" -eq 127 ] || [ "$spctl_status" -eq 127 ]; then
  tools_unavailable=true
fi

evidence_complete=true
if [ -z "$(printf '%s' "$verify_out" | tr -d '[:space:]')" ] ||
  [ -z "$(printf '%s' "$identity_out" | tr -d '[:space:]')" ] ||
  [ -z "$(printf '%s' "$spctl_out" | tr -d '[:space:]')" ]; then
  evidence_complete=false
fi

if [ "$distribution_signed" = true ]; then
  if [ "$spctl_accepted" = true ] && [ "$notarized" = true ]; then
    observed="developer-id-signed and notarized (Gatekeeper accepted, source=Notarized Developer ID)"
  elif [ "$spctl_accepted" = true ]; then
    observed="developer-id-signed (Gatekeeper accepted; spctl did not report Notarized Developer ID)"
  else
    observed="developer-id-signed but Gatekeeper rejected (not notarized / not accepted)"
  fi
elif [ "$developer_id" = true ]; then
  observed="Developer ID authority present but codesign --verify failed (invalid signature)"
elif [ "$adhoc" = true ]; then
  observed="ad-hoc-signed (no Developer ID authority, not notarized; not a distribution signature)"
elif [ "$verify_ok" = true ]; then
  observed="signature verified without a Developer ID authority (not notarized)"
else
  observed="unsigned (no valid signature; not notarized)"
fi
if [ "$app_found" != true ]; then
  observed="unknown (app bundle missing)"
fi

verdict="FAIL"
reasons=""
if [ "$app_found" != true ]; then
  reasons="app bundle not found: $APP_PATH"
elif [ "$state_valid" != true ]; then
  reasons="MACOS_SIGNING_STATE must be one of unsigned|signed|notarized (got '${STATE:-<unset>}')"
elif [ "$tools_unavailable" = true ]; then
  reasons="a required macOS verification tool is unavailable (exit status 127)"
elif [ "$evidence_complete" != true ]; then
  reasons="codesign/spctl produced no output for one or more checks; refusing to classify the signature state"
else
  case "$STATE" in
    unsigned)
      if [ "$developer_id" = true ]; then
        reasons="declared unsigned but codesign -dv reports a Developer ID Application authority"
      elif [ "$spctl_accepted" = true ]; then
        reasons="declared unsigned but spctl accepted the app"
      else
        verdict="PASS"
      fi
      ;;
    signed)
      if [ "$verify_ok" != true ]; then
        reasons="declared signed but codesign --verify --deep --strict failed (exit $verify_status)"
      elif [ "$developer_id" != true ]; then
        reasons="declared signed but codesign -dv reports no Developer ID Application authority"
      elif [ "$spctl_accepted" != true ]; then
        reasons="declared signed but spctl did not accept the app (exit $spctl_status)"
      else
        verdict="PASS"
      fi
      ;;
    notarized)
      if [ "$verify_ok" != true ]; then
        reasons="declared notarized but codesign --verify --deep --strict failed (exit $verify_status)"
      elif [ "$developer_id" != true ]; then
        reasons="declared notarized but codesign -dv reports no Developer ID Application authority"
      elif [ "$spctl_accepted" != true ]; then
        reasons="declared notarized but spctl did not accept the app (exit $spctl_status)"
      elif [ "$notarized" != true ]; then
        reasons="declared notarized but spctl output does not identify a Notarized Developer ID source"
      else
        verdict="PASS"
      fi
      ;;
  esac
fi

SUMMARY_FILE="$EVIDENCE_DIR/summary.md"
{
  printf '# macOS signing evidence\n\n'
  printf -- '- Verdict: **%s**\n' "$verdict"
  printf -- '- Declared signing state: `%s`\n' "${STATE:-<unset>}"
  printf -- '- Observed state: %s\n' "$observed"
  if [ -n "$reasons" ]; then
    printf -- '- Failure reason: %s\n' "$reasons"
  fi
  printf -- '- App bundle: `%s` (found: %s)\n' "$APP_PATH" "$app_found"
  printf -- '- Commit: `%s`\n' "$COMMIT"
  printf -- '- Run: `%s`\n' "$RUN_ID"
  printf -- '- Host: `%s`\n' "$(uname -sm 2>/dev/null || printf 'unknown')"
  printf -- '- Generated (UTC): `%s`\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '\n'
  printf 'Declared states: `unsigned` = no Developer ID Application signature and not accepted by Gatekeeper (an ad-hoc signature may still be present and is recorded below); `signed` = valid Developer ID Application signature plus Gatekeeper acceptance; `notarized` = `signed` plus an spctl source of `Notarized Developer ID`.\n\n'
  printf '## Command results\n\n'
  printf '| Command | Exit status | Raw evidence |\n|---|---|---|\n'
  printf '| `codesign --verify --deep --strict --verbose=2` | %s | `codesign-verify.txt` |\n' "$verify_status"
  printf '| `codesign -dv --verbose=4` | %s | `codesign-identity.txt` |\n' "$identity_status"
  printf '| `spctl -a -vvv` | %s | `spctl.txt` |\n' "$spctl_status"
  printf '\n## codesign --verify --deep --strict --verbose=2 (exit %s)\n\n~~~text\n' "$verify_status"
  printf '%s\n' "${verify_out:-<no output>}"
  printf '~~~\n\n## codesign -dv --verbose=4 (exit %s)\n\n~~~text\n' "$identity_status"
  printf '%s\n' "${identity_out:-<no output>}"
  printf '~~~\n\n## spctl -a -vvv (exit %s)\n\n~~~text\n' "$spctl_status"
  printf '%s\n' "${spctl_out:-<no output>}"
  printf '~~~\n'
} > "$SUMMARY_FILE"

if [ -n "$SUMMARY_TARGET" ]; then
  if ! { printf '\n'; cat "$SUMMARY_FILE"; } >> "$SUMMARY_TARGET"; then
    echo "::warning::Could not append the macOS signing summary to GITHUB_STEP_SUMMARY."
  fi
fi

echo "macOS signing evidence written to $EVIDENCE_DIR/summary.md"
if [ "$verdict" = "PASS" ]; then
  echo "macOS signing gate PASSED (declared=${STATE}, observed=${observed})."
  exit 0
fi
echo "::error::macOS signing gate FAILED (declared=${STATE:-<unset>}, observed=${observed}): $reasons"
exit 1
