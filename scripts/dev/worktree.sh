#!/usr/bin/env bash
# Creates and removes worktrees that have their own node_modules, taken from the main checkout's:
# hard links on Linux, copy-on-write clones on macOS, a plain copy where neither works. .prisma is always
# a real copy, so `prisma generate` in one worktree touches no other.
# A hard-linked tree must never be written in place: a branch that changes package.json or the lockfile
# deletes its node_modules and runs `npm ci` in its own worktree.
# Usage: scripts/dev/worktree.sh add <branch> [base]   (base of a new branch; default origin/dev)
#        scripts/dev/worktree.sh remove <name>         (the folder's name or path)
set -euo pipefail

die() {
  echo "worktree: $*" >&2
  exit 1
}
usage() {
  echo "usage: $0 add <branch> [base] | remove <name>" >&2
  exit 2
}

# The first entry of the list is always the main checkout.
WORKTREES="$(git worktree list --porcelain | sed -n 's/^worktree //p')"
MAIN="${WORKTREES%%$'\n'*}"

copy_modules() { # copy_modules <source dir> <target dir>
  if [[ "$(uname -s)" == Darwin ]]; then
    /bin/cp -a -c "$1" "$2"
  elif ! cp -al "$1" "$2" 2>/dev/null; then
    echo "worktree: hard links are not possible here, making a plain copy"
    rm -rf "$2"
    cp -a "$1" "$2"
  fi
  # Tool caches are rewritten in place.
  rm -rf "$2/.cache"
  if [[ -d "$1/.prisma" ]]; then
    rm -rf "$2/.prisma"
    cp -R "$1/.prisma" "$2/.prisma"
  fi
}

add() {
  local branch="$1" base="${2:-origin/dev}" dir
  dir="$(dirname "$MAIN")/fw-${branch//\//-}"
  [[ ! -e "$dir" ]] || die "$dir already exists"
  git fetch --quiet origin || echo "worktree: fetch failed, using the refs already here" >&2
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    git worktree add "$dir" "$branch"
  elif git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    git worktree add --track -b "$branch" "$dir" "origin/$branch"
  else
    git worktree add --no-track -b "$branch" "$dir" "$base"
  fi

  if [[ ! -d "$MAIN/node_modules" ]]; then
    echo "worktree: $MAIN has no node_modules; run 'npm ci' in $dir"
  elif ! cmp -s "$MAIN/package-lock.json" "$dir/package-lock.json"; then
    echo "worktree: the lockfile differs from the main checkout's; run 'npm ci' in $dir"
  else
    copy_modules "$(cd "$MAIN/node_modules" && pwd -P)" "$dir/node_modules"
  fi
  echo "worktree: $dir"
}

remove() {
  local wanted="${1%/}" dir="" candidate changes unpushed matches=0
  # A path is compared as git lists it, absolute with links resolved; a bare word is a folder name.
  if [[ "$wanted" == */* && -d "$wanted" ]]; then wanted="$(cd "$wanted" && pwd -P)"; fi
  while IFS= read -r candidate; do
    if [[ "$candidate" == "$wanted" || "${candidate##*/}" == "$wanted" ]]; then
      dir="$candidate"
      matches=$((matches + 1))
    fi
  done <<<"$WORKTREES"
  [[ -n "$dir" ]] || die "no worktree named $wanted"
  ((matches == 1)) || die "$matches worktrees are named $wanted; give the path"
  [[ "$dir" != "$MAIN" ]] || die "$dir is the main checkout"
  changes="$(git -C "$dir" status --porcelain --untracked-files=normal)"
  [[ -z "$changes" ]] || die "$dir has uncommitted work:"$'\n'"$changes"
  unpushed="$(git -C "$dir" log --oneline HEAD --not --remotes)"
  [[ -z "$unpushed" ]] || die "$dir has commits that are on no remote:"$'\n'"$unpushed"
  git worktree remove "$dir"
  echo "worktree: removed $dir"
}

case "${1:-}" in
  add)
    [[ $# -ge 2 && $# -le 3 ]] || usage
    add "${@:2}"
    ;;
  remove)
    [[ $# -eq 2 ]] || usage
    remove "$2"
    ;;
  *) usage ;;
esac
