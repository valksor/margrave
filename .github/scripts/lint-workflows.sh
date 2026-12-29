#!/usr/bin/env bash
set -euo pipefail

version=1.7.12
# Verify the upstream release attestations before updating these pins. See CONTRIBUTING.md.
case "${RUNNER_ARCH:-}" in
  X64)
    arch=amd64
    sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    ;;
  ARM64)
    arch=arm64
    sha256=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
    ;;
  *)
    printf 'Unsupported Actionlint runner architecture %s\n' "${RUNNER_ARCH:-unset}" >&2
    exit 1
    ;;
esac
lint_dir=$(mktemp -d "$RUNNER_TEMP/actionlint.XXXXXX")
trap 'rm -f -- "$lint_dir/actionlint.tar.gz" "$lint_dir/actionlint"; rmdir -- "$lint_dir"' EXIT

archive="$lint_dir/actionlint.tar.gz"
curl --fail --silent --show-error --location \
  "https://github.com/rhysd/actionlint/releases/download/v${version}/actionlint_${version}_linux_${arch}.tar.gz" \
  --output "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -
tar -xzf "$archive" -C "$lint_dir" actionlint
"$lint_dir/actionlint"
