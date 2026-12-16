#!/usr/bin/env bash
# Formats the changelog and package.json a release just wrote, and folds the
# result into that release commit.
#
# The release commits first, then this script runs. Formatting the working tree
# alone would leave the commit untouched, so the formatted bytes are amended in.
# A missing trailing newline on the changelog is the defect this is here to catch.
#
# Usage: tools/format-release-output.sh .
#
# Fatal on every failure mode: a missing changelog, a HEAD that is not the release
# commit, prettier erroring, or files that are still unformatted afterwards. A
# silent skip here would hand an unformatted changelog back to the push.

set -euo pipefail

PROJECT_ROOT="${1:-}"
if [ -z "$PROJECT_ROOT" ]; then
  echo "::error title=format-release-output::usage: $0 <project-root> (use . for this repository)" >&2
  exit 1
fi

CHANGELOG="${PROJECT_ROOT}/CHANGELOG.md"
MANIFEST="${PROJECT_ROOT}/package.json"
RELEASE_COMMIT_SUBJECT_PREFIX="chore(release):"

# The release owns exactly these two files. Anything else in the tree is someone
# else's change and must not be swept into the bot commit.
for required in "$CHANGELOG" "$MANIFEST"; do
  if [ ! -f "$required" ]; then
    echo "::error title=format-release-output::${required} does not exist. The release step did not produce the files it owns; refusing to push." >&2
    exit 1
  fi
done

# Guard against formatting a working tree the release never committed. Without
# this the amend below would rewrite whatever commit happens to be at HEAD.
HEAD_SUBJECT=$(git log -1 --format=%s)
case "$HEAD_SUBJECT" in
  "$RELEASE_COMMIT_SUBJECT_PREFIX"*) ;;
  *)
    echo "::error title=format-release-output::HEAD is '${HEAD_SUBJECT}', not a '${RELEASE_COMMIT_SUBJECT_PREFIX}' commit. Run this immediately after nx release; refusing to amend an unrelated commit." >&2
    exit 1
    ;;
esac

# Whatever the release committed must be the only thing staged when we amend, so
# the bot commit keeps exactly its intended contents.
if ! git diff --cached --quiet; then
  echo "::error title=format-release-output::Index was already dirty before formatting. Refusing to amend, since the release commit would absorb unrelated changes." >&2
  exit 1
fi

echo "Formatting release output for ${PROJECT_ROOT}: ${CHANGELOG} ${MANIFEST}"
timeout 300 pnpm exec prettier --write "$CHANGELOG" "$MANIFEST"

# Fold whatever prettier produced into the release commit BEFORE the re-check.
# Ordering matters: `nx release` has already published by now, so the commit must
# go out with the best bytes available even when the formatting is incomplete —
# a red job with a partly-clean commit is recoverable, a commit withheld until the
# registry is ahead of main is not.
if git diff --quiet -- "$CHANGELOG" "$MANIFEST"; then
  echo "Release output was already Prettier-clean; release commit left as is."
else
  git --no-pager diff --stat -- "$CHANGELOG" "$MANIFEST"

  git add "$CHANGELOG" "$MANIFEST"
  # `--no-edit` keeps the release commit's message; the global `commit.gpgsign` set
  # by the workflow's GPG import step re-signs the amended commit, so it stays
  # Verified exactly as the unamended one would have been.
  git commit --amend --no-edit --only "$CHANGELOG" "$MANIFEST"

  if ! git diff --quiet; then
    echo "::error title=format-release-output::Working tree is dirty after the amend; the release commit did not absorb the formatting." >&2
    exit 1
  fi

  echo "Amended release commit with formatted ${PROJECT_ROOT} release output:"
  git log -1 --format='  %H %s'
fi

# A `--write` that "succeeded" is not proof the files are formatted: prettier can
# exit 0 without touching a file, and the re-check is what makes that observable.
# This runs last so the amend above has already happened; a failure here turns the
# job red and names the follow-up rather than silently shipping a broken main.
if ! timeout 300 pnpm exec prettier --check "$CHANGELOG" "$MANIFEST"; then
  echo "::error title=format-release-output::${CHANGELOG} or ${MANIFEST} is still not Prettier-clean after --write. The release commit was amended with the formatted version it could produce; fix these two files in a follow-up commit." >&2
  exit 1
fi
