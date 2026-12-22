#!/usr/bin/env bash
# Runs a heavy command once it fits into this machine's memory, sharing one first-come queue between all
# worktrees. --mem is the command's expected peak. Capacity is read when the script runs, never configured.
# Usage: scripts/dev/heavy.sh [--mem <MB>] [--label <text>] -- <command...>
#        scripts/dev/heavy.sh --machine     (prints total_mb, available_mb and cores)
# Never wrap a command that calls heavy.sh itself: the inner call would wait for the outer one.
set -u

# FW_HEAVY_DIR exists for the tests; every other caller must share the default, one queue per user.
STATE="${FW_HEAVY_DIR:-/tmp/fw-heavy-$(id -u)}"

usage() {
  echo "usage: $0 [--mem <MB>] [--label <text>] -- <command...> | $0 --machine" >&2
  exit 2
}

# A memory limit on this process's cgroup, or on any above it, caps both figures. File cache is reclaimable.
clamp_to_cgroup() {
  local root=/sys/fs/cgroup dir sub max used cache limit free
  local max_file=memory.max used_file=memory.current prefix=""
  if [[ -f $root/cgroup.controllers ]]; then
    sub="$(sed -n 's/^0:://p' /proc/self/cgroup)"
  else
    root=$root/memory max_file=memory.limit_in_bytes used_file=memory.usage_in_bytes prefix=total_
    sub="$(sed -n 's/^[0-9]*:memory://p' /proc/self/cgroup)"
  fi
  dir="$root${sub%/}"
  [[ -d $dir ]] || dir=$root
  while :; do
    max="$(cat "$dir/$max_file" 2>/dev/null)"
    if [[ $max =~ ^[0-9]+$ ]]; then
      limit=$((max / 1048576))
      if ((limit < HOST_MB)); then
        used="$(cat "$dir/$used_file" 2>/dev/null)"
        cache="$(awk -v p="$prefix" '$1 == p "inactive_file" || $1 == p "active_file" { s += $2 } END { printf "%.0f", s }' "$dir/memory.stat" 2>/dev/null)"
        free=$((limit - (${used:-0} - ${cache:-0}) / 1048576))
        if ((limit < TOTAL_MB)); then TOTAL_MB=$limit; fi
        if ((free < AVAIL_MB)); then AVAIL_MB=$((free > 0 ? free : 0)); fi
      fi
    fi
    [[ $dir == "$root" ]] && break
    dir="${dir%/*}"
  done
}

read_machine() {
  if [[ "$(uname -s)" == Darwin ]]; then
    TOTAL_MB=$(($(sysctl -n hw.memsize) / 1048576))
    CORES="$(sysctl -n hw.ncpu)"
    AVAIL_MB="$(vm_stat | awk '
      /page size of/ { for (i = 1; i < NF; i++) if ($i == "of") size = $(i + 1) }
      /^Pages (free|inactive|speculative|purgeable):/ { sub(/\.$/, "", $NF); pages += $NF }
      END { printf "%d", pages * size / 1048576 }')"
  else
    TOTAL_MB="$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo)"
    AVAIL_MB="$(awk '/^MemAvailable:/ { printf "%d", $2 / 1024 }' /proc/meminfo)"
    CORES="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN)"
    HOST_MB=$TOTAL_MB
    clamp_to_cgroup
  fi
}

NEED=1024
LABEL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --machine)
      read_machine
      echo "total_mb=$TOTAL_MB available_mb=$AVAIL_MB cores=$CORES"
      exit 0
      ;;
    --mem)
      [[ ${2:-} =~ ^[0-9]+$ ]] || usage
      NEED=$2
      shift 2
      ;;
    --label)
      [[ -n ${2:-} ]] || usage
      LABEL=$2
      shift 2
      ;;
    --)
      shift
      break
      ;;
    *) usage ;;
  esac
done
[[ $# -gt 0 ]] || usage
[[ -n $LABEL ]] || LABEL="$(basename "$1")"

# /tmp is shared, so a directory or link that someone else made there is never written into.
mkdir -m 700 "$STATE" 2>/dev/null
if [[ -L $STATE || ! -d $STATE || ! -O $STATE ]]; then
  echo "heavy: $STATE is not a directory you own; remove it" >&2
  exit 2
fi
# queue/<ticket> waits, run/<ticket> holds a reservation; both hold "pid command-pid need label".
chmod 700 "$STATE" && mkdir -p "$STATE/queue" "$STATE/run" || exit 2
TICKET=""
CHILD=""
LOCKED=false

# The mutex is a directory holding one file named after its owner's pid. Only the process that removes a
# dead owner's file may remove the directory, and an empty one a minute old was left by a kill.
lock() {
  local owner
  until mkdir "$STATE/mutex" 2>/dev/null; do
    for owner in "$STATE"/mutex/*; do
      if [[ -f $owner ]]; then
        kill -0 "${owner##*/}" 2>/dev/null || { rm "$owner" && rmdir "$STATE/mutex"; } 2>/dev/null
      elif [[ -n "$(find "$STATE/mutex" -maxdepth 0 -mmin +1 2>/dev/null)" ]]; then
        rmdir "$STATE/mutex" 2>/dev/null
      fi
    done
    sleep 0.2
  done
  : >"$STATE/mutex/$$"
  LOCKED=true
}
unlock() {
  rm -f "$STATE/mutex/$$"
  rmdir "$STATE/mutex" 2>/dev/null
  LOCKED=false
}

# Pids of a process and everything it started.
tree() { # tree <root pid> <"pid ppid rss" lines>
  awk -v root="$1" '{ parent[$1] = $2 }
    END { for (p in parent) for (q = p; q > 1; q = parent[q]) if (q == root) { print p; break } }' <<<"$2"
}

# shellcheck disable=SC2317,SC2329 # run by the traps
release() {
  [[ -z $TICKET ]] || rm -f "$STATE/queue/$TICKET" "$STATE/run/$TICKET"
  [[ $LOCKED == false ]] || unlock
}
# shellcheck disable=SC2317,SC2329 # run by the traps
stop() { # stop <exit code>: end the command and its children before the reservation goes.
  if [[ -n $CHILD ]]; then
    # shellcheck disable=SC2046 # one pid per word is wanted
    kill -TERM $(tree "$CHILD" "$(ps -A -o pid=,ppid=)") 2>/dev/null
    wait "$CHILD" 2>/dev/null
  fi
  exit "$1"
}
trap release EXIT
trap 'stop 130' INT
trap 'stop 143' TERM
trap 'stop 129' HUP

reap() {
  local file pid cmd rest
  for file in "$STATE"/queue/* "$STATE"/run/*; do
    [[ -f $file ]] || continue
    read -r pid cmd rest 2>/dev/null <"$file" || pid=""
    # A killed wrapper leaves its command running, which keeps the reservation.
    kill -0 "$pid" 2>/dev/null || kill -0 "$cmd" 2>/dev/null || rm -f "$file"
  done
}

# Sets WAIT to why this ticket cannot start yet, or to nothing when it may.
decide() {
  local file pid cmd need label rss head="" running=0 unused=0 names="" table margin slots
  WAIT=""
  for file in "$STATE"/queue/*; do
    head=$file
    break
  done
  if [[ $head != "$STATE/queue/$TICKET" ]]; then
    read -r pid cmd need label 2>/dev/null <"$head"
    WAIT="behind $label in the queue"
    return
  fi
  table="$(ps -A -o pid=,ppid=,rss=)"
  for file in "$STATE"/run/*; do
    [[ -f $file ]] || continue
    read -r pid cmd need label 2>/dev/null <"$file" || continue
    [[ $cmd == - ]] || pid=$cmd
    running=$((running + 1))
    names="$names $label"
    # What a job has reserved and not yet used is not visible in the machine's free memory.
    rss="$(awk -v ids="$(tree "$pid" "$table")" 'BEGIN { split(ids, a); for (i in a) want[a[i]] = 1 }
      $1 in want { kb += $3 } END { printf "%d", kb / 1024 }' <<<"$table")"
    if ((need > rss)); then unused=$((unused + need - rss)); fi
  done
  # A job always may start on an idle machine, however small the machine.
  ((running > 0)) || return 0
  read_machine
  slots=$((CORES / 2 > 0 ? CORES / 2 : 1))
  margin=$((TOTAL_MB / 10))
  if ((running >= slots)); then
    WAIT="all $slots job slots of $CORES cores are taken by$names"
  elif ((NEED + unused + margin > AVAIL_MB)); then
    WAIT="$NEED MB does not fit beside$names"
    DETAIL="($AVAIL_MB MB free, $unused MB still reserved, $margin MB margin)"
  fi
}

lock
reap
SEQ=$(($(cat "$STATE/seq" 2>/dev/null || echo 0) + 1))
echo "$SEQ" >"$STATE/seq"
TICKET="$(printf '%012d' "$SEQ")"
echo "$$ - $NEED $LABEL" >"$STATE/queue/$TICKET"
unlock

SAID=""
DETAIL=""
while :; do
  lock
  reap
  decide
  if [[ -z $WAIT ]]; then
    mv "$STATE/queue/$TICKET" "$STATE/run/$TICKET"
    unlock
    break
  fi
  unlock
  if [[ $WAIT != "$SAID" ]]; then
    echo "heavy: $LABEL is waiting: $WAIT $DETAIL" >&2
    SAID=$WAIT
  fi
  sleep 1
done
[[ -z $SAID ]] || echo "heavy: $LABEL starts after ${SECONDS}s" >&2

# In the background so that a signal reaches the traps at once; <&0 keeps the caller's stdin.
"$@" <&0 &
CHILD=$!
echo "$$ $CHILD $NEED $LABEL" >"$STATE/$TICKET.new" && mv "$STATE/$TICKET.new" "$STATE/run/$TICKET"
wait "$CHILD"
RC=$?
CHILD=""
exit "$RC"
