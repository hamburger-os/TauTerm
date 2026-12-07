#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

# The Release job has already compiled the application with --no-bundle.
# Never retry compilation, signing, or an unrelated bundler failure.
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
max_attempts=4
delay=5
for ((attempt=1; attempt<=max_attempts; attempt++)); do
  # Remove only generated bundle output, including stale cached updater archives.
  rm -rf -- src-tauri/target/release/bundle
  if npm run tauri -- bundle --bundles dmg,app 2>&1 | tee "$log"; then
    exit 0
  else
    statuses=("${PIPESTATUS[@]}")
  fi
  if (( statuses[1] != 0 )); then
    exit "${statuses[1]}"
  fi
  if (( attempt == max_attempts )) || ! grep -Eq 'bundle_dmg\.sh:.*hdiutil: create failed - Resource busy' "$log"; then
    exit "${statuses[0]}"
  fi
  echo "::warning::macOS DMG creation reported Resource busy (attempt $attempt/$max_attempts); retrying in ${delay}s."
  sleep "$delay"
  delay=$((delay * 2))
done
