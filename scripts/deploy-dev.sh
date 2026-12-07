#!/usr/bin/env bash
# Deploy juicebox-view and its Worker to the Juicebox dev stack, for testing before a release
# (docs/test-deployment.md):
#   scripts/deploy-dev.sh <page-repo> [branch-or-tag] [mcp-ref]
#
#   juicebox-view → Pages juicebox-view-dev (juicebox-view-dev.pages.dev),
#   Worker juicebox-view-mcp-dev (wrangler --env view-dev, juicebox-view-mcp-dev.3dg.io)
#
# <page-repo> is your clone of juicebox-view. It is checked out at [branch-or-tag] (default: its
# main branch) into a throwaway worktree and uploaded by scripts/deploy-page.sh. A tag or a
# local branch is used as it is in the clone; a branch only on origin is fetched. The Worker is
# deployed from juicebox-mcp at [mcp-ref] (default HEAD), also from a worktree, so uncommitted
# changes never ship, and reports `<mcp-ref's branch or tag> (<short sha>)` as its MCP
# serverInfo.version (scripts/version-label.sh), which is checked live after deploying.
# WORKER=0 deploys the Page only.
set -euo pipefail

USAGE="usage: scripts/deploy-dev.sh <page-repo> [branch-or-tag] [mcp-ref]"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WRANGLER_ENV=view-dev
PAGE_URL=https://juicebox-view-dev.pages.dev/
MCP_URL=https://juicebox-view-mcp-dev.3dg.io/mcp
PAGE_REPO="${1:?$USAGE}"
MCP_REF="${3:-HEAD}"
git -C "$PAGE_REPO" rev-parse --git-dir >/dev/null 2>&1 || { echo "$PAGE_REPO is not a git clone" >&2; exit 1; }
git -C "$PAGE_REPO" fetch -q --tags origin || echo "could not fetch $PAGE_REPO's origin; using what the clone has" >&2
PAGE_REF="${2:-$(git -C "$PAGE_REPO" ls-remote --symref origin HEAD | sed -n 's|^ref: refs/heads/\(.*\)\tHEAD$|\1|p')}"
[[ -n "$PAGE_REF" ]] || { echo "could not find $PAGE_REPO's main branch; give a branch or tag" >&2; exit 1; }
WORKER="${WORKER:-1}"

WORK="$(mktemp -d)"
cleanup() {
  git -C "$REPO_ROOT" worktree remove --force "$WORK/mcp" 2>/dev/null || true
  git -C "$PAGE_REPO" worktree remove --force "$WORK/page" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

PAGE_COMMIT=""
for ref in "refs/tags/$PAGE_REF" "refs/heads/$PAGE_REF" "refs/remotes/origin/$PAGE_REF"; do
  if PAGE_COMMIT="$(git -C "$PAGE_REPO" rev-parse -q --verify "$ref^{commit}")"; then break; fi
done
[[ -n "$PAGE_COMMIT" ]] || { echo "$PAGE_REF is neither a tag nor a branch of $PAGE_REPO" >&2; exit 1; }
git -C "$PAGE_REPO" worktree add -q --detach "$WORK/page" "$PAGE_COMMIT"
echo "Page $(git -C "$WORK/page" rev-parse --short HEAD) at $PAGE_REF"

if [[ "$WORKER" != 0 ]]; then
  VERSION="$("$REPO_ROOT/scripts/version-label.sh" "$REPO_ROOT" "$MCP_REF")"
  git -C "$REPO_ROOT" worktree add -q --detach "$WORK/mcp" "$MCP_REF"
  echo "juicebox-mcp $VERSION"
  # Install what package-lock.json records; tags from before it was committed have none.
  (cd "$WORK/mcp" && if [[ -f package-lock.json ]]; then npm ci --no-audit --no-fund --loglevel=error; else npm install --no-audit --no-fund --loglevel=error; fi)
  (cd "$WORK/mcp/packages/server" && npx wrangler deploy --env "$WRANGLER_ENV" \
    --var "SERVER_VERSION:$VERSION" --message "test: page $PAGE_REF, mcp $VERSION")
  "$REPO_ROOT/scripts/check-version.sh" "$MCP_URL" --worker "$VERSION"
fi

(cd "$WORK/page" && npm ci --no-audit --no-fund --loglevel=error)
PAGE_DIR="$WORK/page" PAGE_REF="$PAGE_REF" "$REPO_ROOT/scripts/deploy-page.sh"
echo "test deploy at $PAGE_REF: $PAGE_URL and $MCP_URL"
