#!/usr/bin/env bash
# Replace the running web-terminal binary, or switch back to the previous one.
# Without --go it only checks and prints the targets. It never talks to tmux.
set -u
usage() {
  echo "usage: replace.sh update   --dir DIR --pid PID --port PORT --log FILE --new FILE [--go]
       replace.sh rollback --dir DIR --pid PID --port PORT --log FILE [--go]" >&2
  exit 2
}
die() { echo "replace.sh: $*" >&2; exit 1; }
hash_of() { # empty when the file cannot be read
  [ -r "$1" ] && sha256sum <"$1" | cut -d' ' -f1
}
listens() { # PID is the only owner of listeners on PORT
  local out; out=$(ss -H -ltnp "sport = :$PORT") || return 1
  [ -n "$out" ] && ! grep -qv "pid=$1," <<<"$out"
}

MODE=${1:-}; [ $# -gt 0 ] && shift
DIR='' PID='' PORT='' LOG='' NEW='' GO='' CUR=''
while [ $# -gt 0 ]; do
  case $1 in
    --go) GO=1; shift; continue ;;
    --dir|--pid|--port|--log|--new) [ $# -ge 2 ] || usage ;;
    *) usage ;;
  esac
  case $1 in --dir) DIR=$2 ;; --pid) PID=$2 ;; --port) PORT=$2 ;; --log) LOG=$2 ;; --new) NEW=$2 ;; esac
  shift 2
done
[ -n "$DIR" ] && [ -n "$LOG" ] && [[ $PID =~ ^[1-9][0-9]*$ && $PORT =~ ^[1-9][0-9]*$ ]] || usage
case $MODE in
  update) [ -n "$NEW" ] || usage; KEEP=web-terminal.prev ;;
  rollback) [ -z "$NEW" ] || usage; KEEP=web-terminal.undone ;;
  *) usage ;;
esac

# ---- checks: nothing is changed up to "--go" ----
for c in ss sha256sum setsid; do command -v "$c" >/dev/null || die "$c not found"; done
DIR=$(realpath -e -- "$DIR") || die "no such directory"
[ "$MODE" = update ] || NEW=$DIR/web-terminal.prev
NEW=$(realpath -e -- "$NEW") || die "the binary to start does not exist"
LOG=$(realpath -m -- "$LOG")
BIN=$DIR/web-terminal
[ -O "/proc/$PID" ] || die "process $PID does not exist or is not yours"
exe=$(readlink "/proc/$PID/exe") || die "cannot read the executable of process $PID"
[ "${exe% (deleted)}" = "$BIN" ] || die "process $PID does not run $BIN"
mapfile -d '' -t ARGV <"/proc/$PID/cmdline"
[ "${ARGV[1]:-}" = serve ] || die "process $PID is not 'web-terminal serve'"
listens "$PID" || die "process $PID is not the only listener on port $PORT"
[ -w "$DIR" ] || die "$DIR is not writable"
[ -f "$LOG" ] && [ -w "$LOG" ] || { [ ! -e "$LOG" ] && [ -w "$(dirname "$LOG")" ]; } || die "$LOG is not writable"
"$NEW" >/dev/null 2>&1 </dev/null; [ $? -eq 2 ] || die "$NEW does not run (expected the usage text)"
OLDH=$(hash_of "/proc/$PID/exe"); NEWH=$(hash_of "$NEW")
[ -n "$OLDH" ] && [ -n "$NEWH" ] || die "cannot hash the binaries"
[ "$OLDH" != "$NEWH" ] || die "that version is already running"
mapfile -d '' -t ENVV < <(grep -zE '^[A-Za-z_][A-Za-z0-9_]*=' "/proc/$PID/environ")
[ ${#ENVV[@]} -gt 0 ] || die "cannot read the environment of process $PID"
echo "mode:      $MODE
process:   $PID (${ARGV[*]}), port $PORT
running:   $BIN  $OLDH
start:     $NEW  $NEWH
keep as:   $DIR/$KEEP
log:       $LOG"
[ -n "$GO" ] || { echo "checks passed; nothing changed (add --go to act)"; exit 0; }

# ---- act ----
start() { # start HASH: run $BIN as the old process ran; succeed when it listens
  ( trap - HUP INT TERM PIPE
    exec </dev/null >>"$LOG" 2>&1
    cd "$DIR" || exit
    set -- "$SETSID" ./web-terminal "${ARGV[@]:1}"
    # Every name used above is resolved, so the environment may be replaced now.
    # Exporting keeps its values off the command line, unlike "env -i NAME=value".
    export -n ENVV
    unset $(compgen -e)
    export "${ENVV[@]}"
    exec "$@" ) &
  CUR=$!
  local end=$((SECONDS + 20))
  while [ $SECONDS -lt $end ]; do
    kill -0 "$CUR" 2>/dev/null || return 1
    if listens "$CUR"; then [ "$(hash_of "/proc/$CUR/exe")" = "$1" ]; return; fi
    sleep 0.2
  done
  return 1
}
gone() { # PID has ended; a zombie counts once its port is free (its parent may never collect it)
  local s; s=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
  [[ ${s##*) } == Z* ]] && [ -z "$(ss -H -ltn "sport = :$PORT")" ]
}
stop() { # stop PID: TERM, KILL after 15 s, give up after 20 s (tmux sessions are not its children)
  local t=$SECONDS killed=''
  kill -TERM "$1" 2>/dev/null
  until gone "$1"; do
    [ $((SECONDS - t)) -lt 20 ] || { echo "process $1 does not end" >&2; return 1; }
    [ -n "$killed" ] || [ $((SECONDS - t)) -lt 15 ] || { kill -KILL "$1" 2>/dev/null; killed=1; }
    sleep 0.1
  done
}
put() { cp -- "$1" "$2.tmp" && chmod 755 "$2.tmp" && [ "$(hash_of "$2.tmp")" = "$3" ] && mv -f -- "$2.tmp" "$2"; }

SETSID=$(command -v setsid)
put "$NEW" "$DIR/web-terminal.next" "$NEWH" || die "cannot prepare the new binary; the service was not touched"
put "/proc/$PID/exe" "$DIR/$KEEP" "$OLDH" || die "cannot keep the running binary; the service was not touched"
trap : HUP INT TERM PIPE # do not stop half way
if ! stop "$PID"; then
  rm -f -- "$DIR/web-terminal.next"
  echo "SERVICE IS DOWN: nothing was started and $BIN is unchanged; start it by hand when process $PID is gone" >&2
  exit 4
fi
if mv -f -- "$DIR/web-terminal.next" "$BIN" && start "$NEWH"; then
  echo "OK: $MODE done, process $CUR runs $NEWH"
  exit 0
fi
echo "FAILED: the binary did not start (see the log); switching back" >&2
ENDED=1; [ -z "${CUR:-}" ] || stop "$CUR" || ENDED=''
if put "$DIR/$KEEP" "$BIN" "$OLDH" && [ -n "$ENDED" ] && start "$OLDH"; then
  echo "SWITCHED BACK: process $CUR runs the version from before, $OLDH" >&2
  exit 3
fi
echo "SERVICE IS DOWN: start $DIR/$KEEP by hand" >&2
exit 4
