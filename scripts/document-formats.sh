#!/usr/bin/env bash
# The column names of the WP registry and the week plan, and the examples for their readers, are
# copies of files that the IWE template owns. Never edit them here.
#   document-formats.sh check   fail when a copy differs from the template
#   document-formats.sh update  take the template's files
set -euo pipefail

mode="${1:-}"
[[ "$mode" == check || "$mode" == update ]] || { echo "usage: $0 check|update" >&2; exit 2; }

cd "$(dirname "$0")/.."
source_url="https://raw.githubusercontent.com/TserenTserenov/FMT-exocortex-template/main/scripts"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
different=0

sync_copy() {
  local source="$1" copy="$2"
  curl -fsSL --retry 3 --max-time 30 -o "$work/file.json" "$source_url/$source"
  if [[ "$mode" == update ]]; then
    cp "$work/file.json" "$copy"
  elif ! diff -u "$copy" "$work/file.json"; then
    different=1
  fi
}

sync_copy lib/document-formats.json src/layers/document-formats.json
sync_copy tests/fixtures/document-formats-examples.json src/test-support/document-formats-examples.json

if [[ "$different" == 1 ]]; then
  echo "The copies differ from the template: run scripts/document-formats.sh update, then the tests." >&2
  exit 1
fi
