#!/usr/bin/env bash
# Shared by the GitHub Action and the CircleCI orb.
# Runs world test, writes a markdown summary, JUnit and a comment body, compares with a baseline.
# Never exits non-zero itself: the caller's last step decides, so reports are always published.
#
# In:  WORLD_CLI, IN_CONFIG, IN_AGENT, IN_TRIALS, IN_OUT, IN_BASELINE (none | cache | <dir>)
# Out: $GITHUB_OUTPUT when set, and always $IN_OUT/outputs.env (exit-code, compare-exit-code, report-dir)
#      $IN_OUT/{summary.md,compare.md,comment.md,junit/world.xml,candidate/,baseline/ (if passing)}
set -uo pipefail
world() { node "$WORLD_CLI" "$@"; }

out_abs="$(mkdir -p "$IN_OUT" && cd "$IN_OUT" && pwd)"
rm -rf "$out_abs/candidate" "$out_abs/junit"
mkdir -p "$out_abs/junit"
: > "$out_abs/outputs.env"
output() {
  echo "$1" >> "$out_abs/outputs.env"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
}
output "report-dir=$out_abs"

args=(test --config "$IN_CONFIG" --agent "$IN_AGENT" --out "$out_abs/candidate")
[ -n "$IN_TRIALS" ] && args+=(--trials "$IN_TRIALS")
world "${args[@]}"
code=$?
output "exit-code=$code"

summary="$out_abs/summary.md"
if world report "$out_abs/candidate" --markdown --junit "$out_abs/junit/world.xml" > "$summary" 2>/dev/null || [ -s "$summary" ]; then :; else
  printf '### ❌ World could not run (exit %s)\n\nSee the job log.\n' "$code" > "$summary"
fi

baseline=""
case "$IN_BASELINE" in
  none) ;;
  cache) [ -f "$(ls -d "$out_abs"/baseline/batch_*/summary.json 2>/dev/null | head -1)" ] && baseline="$out_abs/baseline" ;;
  *) baseline="$IN_BASELINE" ;;
esac

cmp_file="$out_abs/compare.md"
: > "$cmp_file"
if [ -n "$baseline" ] && [ -d "$baseline" ]; then
  world compare --baseline "$baseline" --candidate "$out_abs/candidate" --markdown > "$cmp_file"
  output "compare-exit-code=$?"
else
  output "compare-exit-code="
  printf '_No baseline yet: one is saved after the next fully passing run on the baseline branch._\n' > "$cmp_file"
fi

{
  cat "$summary"
  echo
  cat "$cmp_file"
  if [ -n "${GITHUB_RUN_ID:-}" ]; then
    echo
    echo "Full HTML report: the \`${IN_ARTIFACT_NAME:-world-report}\` artifact of [this run]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID)."
  elif [ -n "${CIRCLE_BUILD_URL:-}" ]; then
    echo
    echo "Full HTML report: the Artifacts tab of [this job]($CIRCLE_BUILD_URL)."
  fi
} > "$out_abs/comment.md"
cat "$out_abs/comment.md" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

# A passing run on the baseline branch becomes the next baseline (saved by the action if enabled).
if [ "$code" = "0" ]; then rm -rf "$out_abs/baseline" && cp -R "$out_abs/candidate" "$out_abs/baseline"; fi
exit 0
