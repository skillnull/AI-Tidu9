#!/bin/bash
set -euo pipefail

container=${0##*/}
if ! runtime=$(docker inspect --format '{{if .State.Running}}{{.Path}}{{end}}' -- "$container") || [[ $runtime != /*/node ]]; then
  printf 'Cannot locate the Node runtime in the running %s container.\n' "$container" >&2
  exit 1
fi

tty_options=(-i)
if [[ -t 0 && -t 1 && -t 2 ]]; then
  tty_options+=(-t)
fi
exec docker exec "${tty_options[@]}" -e ANPA_URL=http://127.0.0.1:9651 -e ANPA_TOKEN "$container" \
  "$runtime" "/opt/$container/node_modules/$container/dist/cli.js" "$@"
