#!/usr/bin/env bash
set -euo pipefail

version=1.7.12
# Verify the upstream release attestation before updating this pin. See CONTRIBUTING.md.
sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
lint_dir=$(mktemp -d "$RUNNER_TEMP/actionlint.XXXXXX")
trap 'rm -f -- "$lint_dir/actionlint.tar.gz" "$lint_dir/actionlint"; rmdir -- "$lint_dir"' EXIT

archive="$lint_dir/actionlint.tar.gz"
curl --fail --silent --show-error --location \
  "https://github.com/rhysd/actionlint/releases/download/v${version}/actionlint_${version}_linux_amd64.tar.gz" \
  --output "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive" -C "$lint_dir" actionlint
"$lint_dir/actionlint"
