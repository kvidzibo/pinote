#!/usr/bin/env bash
# shellcheck disable=SC2034 # The tables are read through the name row() is given.
# Summarizes what scripts/launch-times.sh measured as a Markdown table: for each label the median, 90th percentile and
# fastest cold start, the median memory kept in the background if every label has it, and the APK size, and with two
# labels the change from the first to the second.
#
#   scripts/launch-report.sh [--noise PERCENT] OUT [BASE] NEW
#
# A change in time or memory under --noise percent (default 5), or in size under 1%, is marked as no change.
set -euo pipefail

noise=5
if [ "${1:-}" = --noise ]; then noise=$2; shift 2; fi
[ $# = 2 ] || [ $# = 3 ] || { sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2; }
out=$1; shift
labels=("$@")

# Median, 90th percentile (nearest rank), fastest and count of a file of times.
stats() { sort -n "$1" | awk '{ a[NR] = $1 } END { if (!NR) exit 1; printf "%.1f %d %d %d\n", NR % 2 ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2, a[int((NR * 9 + 9) / 10)], a[1], NR }'; }
mib() { awk -v b="$1" 'BEGIN { printf "%.2f MiB", b / 1048576 }'; }

# The change from $1 to $2 with its unit $3, marked against the noise $4 in percent.
change() {
  awk -v old="$1" -v new="$2" -v unit="$3" -v noise="$4" 'BEGIN {
    if (new == old) { printf "⚪ no change"; exit }
    pct = (new - old) * 100 / old; diff = new - old
    mark = pct >= noise ? "🔴" : pct <= -noise ? "🟢" : "⚪"
    abs = diff < 0 ? -diff : diff
    if (unit != "B") diff = sprintf("%.0f %s", abs, unit)
    else if (abs >= 1048576) diff = sprintf("%.2f MiB", abs / 1048576)
    else diff = sprintf("%.1f KiB", abs / 1024)
    sign = new < old ? "−" : "+"
    printf "%s %s%.1f%% (%s%s)", mark, sign, pct < 0 ? -pct : pct, sign, diff
  }'
}

declare -A median p90 fastest memory size
nomemory=
for label in "${labels[@]}"; do
  read -r "median[$label]" "p90[$label]" "fastest[$label]" _ < <(stats "$out/$label.txt") ||
    { echo "No times in $out/$label.txt" >&2; exit 1; }
  # Measured on an emulator under adb root only.
  read -r "memory[$label]" _ < <(stats "$out/$label.memory" 2> /dev/null) || nomemory=yes
  size[$label]=$(cat "$out/$label.size")
done

# A row of the table: its name, its unit, the noise in percent and the name of its values.
row() {
  local name=$1 unit=$2 noise=$3
  local -n values=$4
  printf '| %s |' "$name"
  for label in "${labels[@]}"; do
    if [ "$unit" = B ]; then printf ' %s |' "$(mib "${values[$label]}")"; else printf ' %.0f ms |' "${values[$label]}"; fi
  done
  if [ ${#labels[@]} = 2 ]; then
    printf ' %s |' "$(change "${values[${labels[0]}]}" "${values[${labels[1]}]}" "$unit" "$noise")"
  fi
  echo
}

printf '| |'; printf ' %s |' "${labels[@]}"; [ ${#labels[@]} = 2 ] && printf ' Change |'; echo
printf '|---|'; printf -- '---:|%.0s' "${labels[@]}"; [ ${#labels[@]} = 2 ] && printf -- '---:|'; echo
row 'Cold start, median' ms "$noise" median
row 'Cold start, 90th percentile' ms "$noise" p90
row 'Cold start, fastest' ms "$noise" fastest
[ -n "$nomemory" ] || row 'Memory in the background, median' B "$noise" memory
row 'APK size' B 1 size
echo
if [ ${#labels[@]} = 2 ]; then
  echo "🔴 slower or larger · 🟢 faster or smaller · ⚪ under ${noise}% in time or memory or 1% in size, which is noise"
  echo
fi
echo "<details><summary>Each launch, in ms, and each memory measurement, in MiB</summary>"
echo
for label in "${labels[@]}"; do
  echo "- $label: $(paste -sd ' ' "$out/$label.txt")$( [ -s "$out/$label.memory" ] && awk '{ printf "%s%.1f", (NR > 1 ? " " : "; "), $1 / 1048576 }' "$out/$label.memory")"
done
echo
echo "</details>"
