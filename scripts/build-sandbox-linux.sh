#!/usr/bin/env bash
set -Eeuo pipefail
project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
output="${1:-$project_root/dist/rikkahub-sandbox}"
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || { printf 'Linux x86_64 required\n' >&2; exit 1; }
mkdir -p "$(dirname -- "$output")"
"${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Werror -D_FORTIFY_SOURCE=2 -fstack-protector-strong -static-pie \
  -Wl,-z,relro,-z,now "$project_root/sandbox/linux/launcher.c" -o "$output"
chmod 0755 "$output"
printf 'Built %s\n' "$output"
