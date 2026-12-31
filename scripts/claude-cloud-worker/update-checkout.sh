#!/bin/bash
# Brings the cached tlda checkout ($1) to origin's main at session start.
#
# The environment's setup script clones tlda once, into the environment's
# cache, and the cache is rebuilt only when the setup script changes or after
# about two days. The hook and the tlda MCP server run that checkout, so
# without this a session runs whatever revision the last cache build cloned.
# Run by the SessionStart hook wrapper setup.sh writes, before it runs the
# hook. Then, whatever happened to the checkout, its npm dependencies are
# installed unless the last complete install was of its package-lock.json
# (install-deps.sh --if-needed), so an install that failed in one session is
# retried in the next. Prints one status line; never fails the session: when
# the fetch, the move or the install fails, the line says so.
#
# The hook also runs when a session resumes, on a checkout an agent works in.
# Work found there is never moved: the checkout is updated only while it holds a
# revision this script or the clone put there and no tracked file is changed.
#
# The move below can replace this file while it runs. git writes a new file
# rather than rewriting the old one in place, so this run keeps reading the
# revision it started from.

# Why this checkout is an agent's own and stays as it is; nothing if it is not.
# The clone is shallow, so ancestry cannot say whose a commit is. A revision is
# origin's if it is the last one put here, origin main as last fetched, or the
# clone's own, which is the first the reflog names.
own_work() {
  local repo=$1 head=$2 base=$3 known=$4 branch
  if [ "$head" != "$known" ] && [ "$head" != "$(cat "$base" 2>/dev/null)" ] \
    && [ "$head" != "$(git -C "$repo" reflog show --format=%H HEAD 2>/dev/null | tail -n 1)" ]; then
    branch=$(git -C "$repo" branch --show-current)
    echo "${branch:-a detached HEAD} has work of its own"
  elif [ -n "$(git -C "$repo" status --porcelain --untracked-files=no 2>&1)" ]; then
    echo "uncommitted changes"
  fi
}

update_checkout() {
  local repo=$1 at before after out checkout known base own
  at=$(date -u +%H:%M:%SZ)
  if ! before=$(git -C "$repo" rev-parse HEAD 2>/dev/null); then
    echo "tlda checkout: $repo is not a git checkout; not updated"
    return 0
  fi
  base=$(git -C "$repo" rev-parse --path-format=absolute --git-path tlda-checkout-base)
  # Read before the fetch, which moves it.
  known=$(git -C "$repo" rev-parse --verify --quiet refs/remotes/origin/main)
  if ! out=$(git -C "$repo" fetch --quiet --depth 1 origin main 2>&1); then
    checkout="fetching origin main failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
  else
    after=$(git -C "$repo" rev-parse FETCH_HEAD)
    if [ "$after" = "$before" ]; then
      checkout="${before:0:9}, current with origin main at $at"
      echo "$after" > "$base"
    elif own=$(own_work "$repo" "$before" "$base" "$known") && [ -n "$own" ]; then
      checkout="kept at ${before:0:9}, not updated to origin main ${after:0:9} at $at: $own"
    # --keep stops rather than overwrite a file git does not have.
    elif ! out=$(git -C "$repo" reset --quiet --keep "$after" 2>&1); then
      checkout="moving to origin main ${after:0:9} failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
    else
      checkout="updated ${before:0:9} to origin main ${after:0:9} at $at"
      echo "$after" > "$base"
    fi
  fi
  local head deps
  head=$(git -C "$repo" rev-parse --short=9 HEAD)
  if ! out=$(bash "$repo/scripts/claude-cloud-worker/install-deps.sh" --if-needed "$repo" 2>&1); then
    deps="; installing its dependencies failed ($(printf '%s' "$out" | tail -n 1)): they are not verified for $head and the tlda MCP server may not start; the next session installs again"
  elif [ "$(printf '%s' "$out" | tail -n 1)" = installed ]; then
    deps="; dependencies installed for $head"
  else
    deps=''
  fi
  echo "tlda checkout: $checkout$deps"
}
update_checkout "$1"
exit 0
