#!/usr/bin/env bash
set -euo pipefail

NAME=$(jq -er .name pi/package.json)
VERSION=$(jq -er .version pi/package.json)
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected a stable npm version" >&2; exit 1; }

# Registry failures must fail, not masquerade as a new version.
VERSIONS=$(npm view "$NAME" versions --json --prefer-online)
jq -es 'length == 1 and (.[0] | type == "array" and all(.[]; type == "string"))' <<< "$VERSIONS" >/dev/null
if jq -e --arg v "$VERSION" 'index($v) != null' <<< "$VERSIONS" >/dev/null; then
  echo "Skip: $NAME@$VERSION already on npm"
else
  echo "version=$VERSION" >> "$GITHUB_OUTPUT"
fi
