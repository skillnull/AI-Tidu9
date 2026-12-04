#!/bin/sh
set -eu

if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
  printf '%s\n' 'Usage: sh scripts/bundle-self-host.sh <linux/amd64|linux/arm64> <version-tag> <new-output-directory> [full]' >&2
  exit 2
fi

platform=$1
tag=$2
output=$3
mode=${4:-team}
case "$platform" in linux/amd64|linux/arm64) ;; *) exit 2 ;; esac
case "$tag" in ''|[.-]*|*[!a-zA-Z0-9_.-]*) exit 2 ;; esac
case "$mode" in team|full) ;; *) exit 2 ;; esac
if [ -e "$output" ] || [ -L "$output" ]; then
  printf '%s\n' 'Choose a new output directory; existing deployment files are not overwritten.' >&2
  exit 2
fi

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
image="ai-tidu9:$tag-${platform#linux/}"
postgres="ai-tidu9-postgres:$tag-${platform#linux/}"
docker buildx build --platform "$platform" --load --tag "$image" \
  --file "$root/config/docker/Dockerfile.self-host" "$root"
if [ "$mode" = full ]; then
  docker pull --platform "$platform" postgres:17-alpine
  docker image tag postgres:17-alpine "$postgres"
fi

mkdir -- "$output"
cp "$root/config/docker/compose.self-host.yml" "$output/compose.yml"
cp "$root/config/docker/team.example.json" "$output/team.example.json"
printf 'SELF_HOST_IMAGE=%s\n' "$image" > "$output/release.env"
if [ "$mode" = full ]; then
  printf 'SELF_HOST_POSTGRES_IMAGE=%s\n' "$postgres" >> "$output/release.env"
  docker image save --output "$output/images.tar" "$image" "$postgres"
else
  docker image save --output "$output/images.tar" "$image"
fi
(
  cd -- "$output"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum images.tar compose.yml release.env team.example.json > SHA256SUMS
  else
    shasum -a 256 images.tar compose.yml release.env team.example.json > SHA256SUMS
  fi
)
