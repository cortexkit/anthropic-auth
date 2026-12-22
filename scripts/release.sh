#!/usr/bin/env bash
set -euo pipefail

# release.sh — Tag and push a new CortexKit Anthropic auth monorepo release
#
# Usage:
#   ./scripts/release.sh 1.8.0        # release v1.8.0
#   ./scripts/release.sh 1.8.0 --dry  # preview without committing/pushing

VERSION="${1:-}"
DRY="${2:-}"

if [[ -z "$VERSION" ]]; then
  echo "Usage: ./scripts/release.sh <version> [--dry]"
  echo "  e.g. ./scripts/release.sh 1.8.0"
  exit 1
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?(\+[a-zA-Z0-9.]+)?$ ]]; then
  echo "Error: '$VERSION' is not valid semver (expected X.Y.Z)"
  exit 1
fi

TAG="v$VERSION"

if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "Error: tag '$TAG' already exists"
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Error: working tree is not clean — commit or stash changes first"
  git status --short
  exit 1
fi

BRANCH=$(git branch --show-current)
if [[ "$BRANCH" != "main" && "$BRANCH" != "master" ]]; then
  echo "Warning: releasing from '$BRANCH' (not main/master)"
  read -rp "Continue? [y/N] " confirm
  if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
    echo "Aborted."
    exit 1
  fi
fi

echo "→ Verifying workspace lockfile..."
bun run check:workspace-lock || { echo "Error: Workspace lockfile does not match package manifests"; exit 1; }

echo ""
echo "  Releasing CortexKit Anthropic auth packages $TAG"
echo "  ───────────────────────────────────────────────"
echo ""

if [[ "$DRY" == "--dry" ]]; then
  echo "→ Version sync (dry run):"
  bun scripts/version-sync.mjs "$VERSION" --dry-run
  echo ""
  echo "[DRY RUN] Would commit, tag $TAG, and push to origin."
  exit 0
fi

echo "→ Running pre-release checks..."
echo ""

echo "  bun lint..."
bun run lint 2>&1 || { echo "Error: Lint failed"; exit 1; }

echo "  bun typecheck..."
bun run typecheck 2>&1 || { echo "Error: Typecheck failed"; exit 1; }

echo "  bun test..."
bun run test 2>&1 || { echo "Error: Tests failed"; exit 1; }

echo "  bun build..."
bun run build 2>&1 || { echo "Error: Build failed"; exit 1; }

echo "  packed CLI and TUI smoke..."
TUI_SMOKE_SKIP_BUILD=1 bun run --cwd packages/opencode smoke:tui 2>&1 || { echo "Error: Packed CLI/TUI smoke failed"; exit 1; }

echo "  ✓ All checks passed"
echo ""

echo "→ Syncing version to $VERSION..."
bun scripts/version-sync.mjs "$VERSION"
bun run check:workspace-lock
echo ""

echo "→ Committing version bump..."
git add -A
if git diff --cached --quiet; then
  echo "  (no changes — version already at $VERSION)"
else
  git commit -m "release: $TAG"
fi

echo "→ Pushing $BRANCH to origin..."
git push origin "$BRANCH"
echo ""

# The release workflow publishes only a commit whose CI run on main passed, so
# the tag waits for that run.
COMMIT=$(git rev-parse HEAD)
echo "→ Waiting for CI on main at $COMMIT..."
CONCLUSION=""
for _ in $(seq 1 180); do
  CONCLUSION=$(gh run list --workflow ci.yml --branch main --event push --commit "$COMMIT" --limit 1 --json conclusion --jq '.[0].conclusion // ""' 2>/dev/null || true)
  [[ -n "$CONCLUSION" ]] && break
  sleep 30
done
if [[ "$CONCLUSION" != "success" ]]; then
  echo "Error: CI on main did not pass (${CONCLUSION:-no result in 90 minutes}); not tagging $TAG"
  exit 1
fi

echo "→ Creating tag $TAG..."
git tag -a "$TAG" -m "Release $TAG"
git push origin "$TAG"
echo ""

echo "  ✓ Tagged $TAG"
echo "  → GitHub Actions will now: check the CI result → build → test the packages on Windows → publish core, OpenCode, and Pi"
echo "  → Watch: https://github.com/cortexkit/anthropic-auth/actions"
