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
credential_location=()
case ${1-} in
  token|tok)
    data_path=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "bind") (eq .Destination "/var/lib/jf-anpa")}}{{.Source}}{{end}}{{end}}' -- "$container")
    if [[ -n $data_path && -f $data_path/api/identities.json ]]; then
      credential_location=(-e "ANPA_SERVER_IDENTITIES_PATH=$data_path/api/identities.json")
    fi
    ;;
esac
exec docker exec "${tty_options[@]}" -e ANPA_URL=http://127.0.0.1:9651 -e ANPA_TOKEN "${credential_location[@]}" "$container" \
  "$runtime" "/opt/$container/node_modules/$container/dist/cli.js" "$@"
