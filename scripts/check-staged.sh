#!/bin/sh
set -eu

# Check the proposed commit, not unstaged fixes or untracked documents.
snapshot=$(mktemp -d "${TMPDIR:-/tmp}/fyllo-commit.XXXXXXXX")
trap 'rm -rf "$snapshot"' EXIT
git checkout-index --all --prefix="$snapshot/"

# Use installed dependencies, but resolve workspace sources from the index.
ln -s "$PWD/node_modules" "$snapshot/node_modules"
for package in "$snapshot"/packages/*; do
  modules="$PWD/packages/${package##*/}/node_modules"
  if [ -d "$modules" ]; then
    ln -s "$modules" "$package/node_modules"
  fi
done

# The GitHub example creates its own Git repository. Never pass it our index.
unset $(git rev-parse --local-env-vars)
cd "$snapshot"
# Run the staged package.json's checks without installing inside the snapshot.
pnpm --config.verify-deps-before-run=false run '/^check:/'
