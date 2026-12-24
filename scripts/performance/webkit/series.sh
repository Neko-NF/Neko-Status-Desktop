#!/usr/bin/env bash
# Same order, duration and repetition counts as linux/series.sh. Never reuse preflight data.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
group="$1"
shift
case "$group" in
  common) scenarios=(short idle active tray cycles reconnect resident) ;;
  default) scenarios=(short idle tray) ;;
  *) echo 'Expected common or default before benchmark arguments' >&2; exit 2 ;;
esac
for scenario in "${scenarios[@]}"; do
  case "$scenario" in
    short|reconnect) rounds=3 ;;
    *) rounds=1 ;;
  esac
  for ((round=1; round<=rounds; round++)); do
    printf '%s %s %s %s\n' "$(date -u +%FT%TZ)" "$group" "$scenario" "$round"
    python3 -B "$here/measure.py" "$@" --scenario "$scenario" --round "$round" --group "$group"
  done
done
