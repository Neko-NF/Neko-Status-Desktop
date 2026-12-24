#!/usr/bin/env bash
# Every scenario gets its own ephemeral profile, loopback fixture, PID namespace and X server.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
group="$1"
shift
case "$group" in
  common) scenarios=(idle active tray cycles reconnect resident) ;;
  default) scenarios=(idle tray) ;;
  *) echo 'Expected common or default before benchmark arguments' >&2; exit 2 ;;
esac
for scenario in short "${scenarios[@]}"; do
  case "$scenario" in
    short|reconnect) rounds=3 ;;
    *) rounds=1 ;;
  esac
  for ((round=1; round<=rounds; round++)); do
    printf '%s %s %s %s\n' "$(date -u +%FT%TZ)" "$group" "$scenario" "$round"
    python3 -B "$dir/bench.py" "$@" --scenario "$scenario" --round "$round" --group "$group"
  done
done
