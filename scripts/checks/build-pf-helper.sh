#!/bin/bash
set -euo pipefail

output=$1
[[ "$(basename "$output")" == foliome-pf-arm64 ]]
[[ "$(xcrun --sdk macosx --show-sdk-version)" == 15.4 ]]
compiler=$(xcrun --sdk macosx --find clang)
"$compiler" --version | grep -q '^Apple clang version 17\.0\.0 (clang-1700\.0\.13\.3)$'

"$compiler" -arch arm64 -isysroot "$(xcrun --sdk macosx --show-sdk-path)" \
  -mmacosx-version-min=15.0 -g0 -Wl,-no_uuid \
  -Wall -Wextra -Werror -o "$output" scripts/checks/foliome-pf.c
[[ "$(stat -f '%z' "$output")" -le 1048576 ]]
codesign --verify "$output"
[[ "$("$output" abi)" == '40084408 c0104409 c0284459 c028445a 40' ]]
printf '0000000000000001\n' | "$output" receipt-valid
if printf '0000000000000001\n0' | "$output" receipt-valid; then
  exit 1
fi
