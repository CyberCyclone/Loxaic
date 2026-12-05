#!/bin/sh
# Entrypoint for the llama.cpp sidecar in Docker Compose (LLAMA_MODE=attach).
#
# The Loxaic server owns the models directory and the preset file: it downloads
# GGUFs into the shared volume and writes models.ini, and asks this router to
# re-read it (GET /models?reload=1) whenever an admin enables a model or
# changes its settings. This script only starts llama-server in router mode
# against that file, once it exists.
#
# It also records what `--list-devices` finds, into the shared volume, so the
# admin screen can say when this container sees no GPU at all — models would
# then run on the CPU, and that must never happen without saying so. And what
# `--help` lists, which is what an admin's extra llama.cpp options are checked
# against: a key this build does not know would stop it from starting.
set -eu

DIR="${LLAMA_DIR:-/data/llama}"
PRESET="$DIR/models.ini"
KEYFILE="$DIR/router.key"
BIN="${LLAMA_SERVER_BIN:-/app/llama-server}"

"$BIN" --list-devices > "$DIR/router-devices.txt" 2>&1 || true
"$BIN" --help > "$DIR/router-help.txt" 2>&1 || true
# The build's version keys the server's cache of weight measurements.
"$BIN" --version > "$DIR/router-version.txt" 2>&1 || true

# Weight measurements (apps/server/src/llama/weight-report.ts): the server asks
# where a model's weights would go, and only this container has llama.cpp. It
# drops `<id>.req` in fit-requests/, holding one path relative to $DIR — a
# downloaded model, or a header-only stub of one not downloaded — and this
# loop answers `<id>.out`: `status <exit code>` (or `missing`, `invalid`),
# llama-fit-params' stdout, then `--- stderr` and its last lines. Every
# argument is built here; the request supplies one path and nothing else, and
# the devices come from the preset the server wrote. Needs the `full-*` image:
# the `server-*` ones carry llama-server alone.
FIT="${LLAMA_FIT_BIN:-$(dirname "$BIN")/$(basename "$BIN" | sed 's/llama-server/llama-fit-params/')}"
REQS="$DIR/fit-requests"

# A failed step answers (or skips) that one request; nothing may end the loop.
answer() {
  {
    printf 'status %s\n' "$2"
    if [ -n "${3:-}" ]; then cat "$3"; fi
    if [ -n "${4:-}" ]; then
      printf '\n--- stderr\n'
      tail -n 50 "$4"
    fi
  } > "$1.out.tmp" 2>/dev/null && mv "$1.out.tmp" "$1.out" 2>/dev/null
  rm -f "$1.out.tmp" "$1.stdout" "$1.stderr" 2>/dev/null
  return 0
}

# Under the server's own 60 s deadline where `timeout` exists (the llama.cpp
# images are Ubuntu): a header that keeps the parser busy must not hold up
# every request after it.
run_fit() {
  if command -v timeout >/dev/null 2>&1; then timeout 60 "$@"; else "$@"; fi
}

measure_loop() {
  # The script runs under `set -eu`; this loop must outlive any one failure
  # (a full volume, a request removed while read), or every later
  # measurement waits out the server's deadline.
  set +e
  mkdir -p "$REQS"
  while :; do
    # Requests and answers past the server's 60 s deadline: nobody reads them.
    find "$REQS" -type f -mmin +2 -delete 2>/dev/null
    for req in "$REQS"/*.req; do
      [ -e "$req" ] || continue
      id="${req%.req}"
      rel="$(head -n 1 "$req" 2>/dev/null)"
      rm -f "$req"
      case "$rel" in
        "" | /* | .. | ../* | */.. | */../* | *[!A-Za-z0-9._/@+=,-]*) answer "$id" invalid; continue ;;
      esac
      if [ ! -x "$FIT" ]; then answer "$id" missing; continue; fi
      dev="$(sed -n 's/^device = //p' "$PRESET" 2>/dev/null | head -n 1)"
      if [ "$dev" = "none" ]; then
        set -- --device none --n-gpu-layers 0
      elif [ -n "$dev" ]; then
        set -- --device "$dev" --n-gpu-layers all
      else
        set -- --n-gpu-layers all
      fi
      run_fit "$FIT" -m "$DIR/$rel" --fit-print on -c 512 "$@" > "$id.stdout" 2> "$id.stderr"
      answer "$id" "$?" "$id.stdout" "$id.stderr"
    done
    sleep 1
  done
}

# The router never runs unauthenticated: llama.cpp allows every CORS origin,
# so without a key any page in the operator's browser could unload models or
# reload the list. The server mints the key into the shared volume (0600)
# unless LLAMA_API_KEY is set for both processes.
while [ ! -f "$PRESET" ] || { [ -z "${LLAMA_API_KEY:-}" ] && [ ! -s "$KEYFILE" ]; }; do
  echo "llama-router: waiting for $PRESET and $KEYFILE (the Loxaic server writes them when it starts)"
  sleep 2
done
if [ -z "${LLAMA_API_KEY:-}" ]; then
  LLAMA_API_KEY="$(tr -d '[:space:]' < "$KEYFILE")"
  export LLAMA_API_KEY
fi

measure_loop &

# Keep `--models-max 0`: Loxaic does all unloading (apps/server/src/llama/room.ts),
# so llama.cpp must never evict a model by count.
exec "$BIN" \
  --host "${LLAMA_ROUTER_HOST:-0.0.0.0}" \
  --port "${LLAMA_ROUTER_PORT:-8080}" \
  --models-preset "$PRESET" \
  --models-max 0 \
  "$@"
