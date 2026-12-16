#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 RUN PLAYER_ID" >&2
  exit 2
fi

run=$1
player=$2
case "$run" in
  ''|.|..|*/*) echo "Run must be a directory name under .agent-republic" >&2; exit 2 ;;
esac
case "$player" in
  ''|*[!a-zA-Z0-9_-]*) echo "Invalid player ID: $player" >&2; exit 2 ;;
esac

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
db="$repo/.agent-republic/$run/run.sqlite"
if [ ! -f "$db" ]; then
  echo "Run database not found: $db" >&2
  exit 1
fi

output="./snapshot-$player.json"
temp=$(mktemp "$output.XXXXXX")
trap 'rm -f "$temp"' 0
trap 'exit 1' HUP INT TERM
npm --prefix "$repo" run --silent agent-republic -- snapshot --db "$db" --run "$run" --player "$player" > "$temp"
mv -f "$temp" "$output"
echo "Saved $output"
