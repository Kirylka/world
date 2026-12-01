#!/usr/bin/env bash
# Keeps exactly one World comment per PR (per baseline-key): updates it instead of adding more.
set -euo pipefail
[ -s "$BODY_FILE" ] || exit 0
body="$(printf '%s\n%s\n' "$MARKER" "$(head -c 60000 "$BODY_FILE")")"
repo="$GITHUB_REPOSITORY"
existing="$(gh api "repos/$repo/issues/$PR_NUMBER/comments?per_page=100" --jq "[.[] | select(.body | startswith(\"$MARKER\"))][0].id // empty")"
if [ -n "$existing" ]; then
  gh api -X PATCH "repos/$repo/issues/comments/$existing" -f body="$body" >/dev/null
else
  gh api -X POST "repos/$repo/issues/$PR_NUMBER/comments" -f body="$body" >/dev/null
fi
echo "World summary posted on #$PR_NUMBER"
