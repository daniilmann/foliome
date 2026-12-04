#!/bin/bash
set -euo pipefail

output=$1
[[ "$(basename "$output")" == foliome-pf-arm64 ]]
[[ "$(xcrun --sdk macosx --show-sdk-version)" == 15.4 ]]
sdk=$(xcrun --sdk macosx --show-sdk-path)
compiler=$(xcrun --sdk macosx --find clang)
"$compiler" --version | grep -q '^Apple clang version 17\.0\.0 (clang-1700\.0\.13\.3)$'

compile() {
  local target_arch=$1
  shift
  "$compiler" -arch "$target_arch" -isysroot "$sdk" \
    -mmacosx-version-min=15.0 -g0 -Wl,-no_uuid \
    -Wall -Wextra -Werror "$@" scripts/checks/foliome-pf.c
}
compile arm64 -o "$output"
[[ "$(xcrun lipo -archs "$output")" == arm64 ]]
[[ "$(stat -f '%z' "$output")" -le 1048576 ]]
codesign --verify "$output"

probe="$output"
case "$(uname -m)" in
  arm64) ;;
  x86_64)
    smoke=$(mktemp -d "/private/tmp/foliome-pf-smoke.XXXXXXXX")
    trap 'rm -f "$smoke/foliome-pf-smoke"; rmdir "$smoke"' EXIT
    probe="$smoke/foliome-pf-smoke"
    compile x86_64 -DFOLIOME_PF_SMOKE_ONLY=1 -o "$probe"
    [[ "$(xcrun lipo -archs "$probe")" == x86_64 ]]
    denial=0
    symbols=$(xcrun nm -u "$probe")
    if grep -Eq '[[:space:]](_ioctl|_proc_pidinfo|_kill)$' <<< "$symbols"; then
      exit 1
    fi
    "$probe" unsupported-smoke-command || denial=$?
    [[ "$denial" == 77 ]]
    ;;
  *) exit 1 ;;
esac
[[ "$("$probe" abi)" == '40084408 c0104409 c0284459 c028445a 40' ]]
printf '0000000000000001\n' | "$probe" receipt-valid
invalid=0
printf '0000000000000001\n0' | "$probe" receipt-valid || invalid=$?
[[ "$invalid" == 65 ]]
