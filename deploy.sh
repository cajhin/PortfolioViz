#!/usr/bin/env bash
# Run on dev to copy the working versions of Git-tracked files to production, through the web
# share cube serves the page from: /Volumes/web/portfolioviz on macOS, /mnt/web/portfolioviz on
# Linux (or $PORTFOLIOVIZ_SHARE). No SSH.
#
#   ./deploy.sh       check clean Git, back up prod's database, copy, check HTTP
#   ./deploy.sh -n    preview the transfer
#
# Git metadata and untracked files are excluded. Production files that aren't in the transfer
# (the database included) are left in place; a file deleted from Git stays there too.
# The database is backed up first, by copying its file to the NAS (db.py's backup folders; or
# $PORTFOLIO_BACKUP_DIR) and checking the copy — SQLite can't open it on the share.
# The server is not restarted: an admin's "Restart Server" button on the page does that (it
# appears once server.py or a module it imports changed), and the restarted server migrates the
# database the first time it opens it.

set -euo pipefail
cd "$(dirname "$0")"

usage() { echo "usage: $0 [-n|--dry-run]" >&2; exit 2; }
dry=0
case "${1:-}" in
    -n|--dry-run) dry=1 ;;
    "") ;;
    *) usage ;;
esac
[ "$#" -le 1 ] || usage

if [ -n "${PORTFOLIOVIZ_SHARE:-}" ]; then target=$PORTFOLIOVIZ_SHARE
elif [ "$(uname)" = Darwin ]; then target=/Volumes/web/portfolioviz
else target=/mnt/web/portfolioviz
fi
# an unmounted share leaves an empty (or no) folder behind — never deploy into that
[ -f "$target/scripts/db.py" ] && [ -f "$target/data/portfolio.db" ] || {
    echo "deploy: $target is not the production copy (share not mounted?)" >&2; exit 1; }

printf "%s" "This script copies the dev system (only checked in files) to $target (any key to continue)"
IFS= read -r -s -n 1 || exit 1
printf '\n'

echo "Checking the local Git working tree"
status=$(git status --porcelain --untracked-files=all)
if [ -n "$status" ]; then
    printf '%s\n' "$status" >&2
    echo "deploy: local Git working tree is not clean — commit or stash changes before deploying" >&2
    exit 1
fi

command -v rsync >/dev/null 2>&1 || { echo "deploy: rsync not found" >&2; exit 1; }
manifest=$(mktemp)
trap 'rm -f "$manifest" "$manifest.db"' EXIT
git ls-files -z > "$manifest"
[ -s "$manifest" ] || { echo "deploy: no tracked files found" >&2; exit 1; }

schema() { sed -n 's/^SCHEMA_VERSION *= *\([0-9]*\).*/\1/p' "$1/scripts/db.py"; }
old_schema=$(schema "$target"); new_schema=$(schema .)
if [ "$old_schema" != "$new_schema" ]; then
    echo "Schema change: production is at version $old_schema, this deploy brings $new_schema."
    echo "  (Tried on a copy of prod's latest backup first? See CLAUDE.md, Deploying.)"
fi

# -rlpt, not -a: owner and group can't be set on the share. Modify-window absorbs its timestamps'
# coarser resolution, so unchanged files aren't copied again.
args=(-rlpt -0 --files-from="$manifest" --modify-window=2 --itemize-changes)

if [ "$dry" = 1 ]; then
    rsync "${args[@]}" --dry-run ./ "$target/"
    echo "Dry run: a real deploy backs up the database before copying, then checks HTTP on cube."
    exit 0
fi

echo "Backing up the production database before copying files"
# SQLite can't open a database on the share (no locking over SMB), so this copies the file and
# then checks the copy: one caught in the middle of a write fails the check and is taken again.
for d in /Volumes/nas/bkp/portfolioviz /mnt/data/nas/bkp/portfolioviz /mnt/nas/bkp/portfolioviz; do
    [ -d "$(dirname "$d")" ] && { bkdir=${PORTFOLIO_BACKUP_DIR:-$d}; break; }
done
[ -n "${bkdir:-}" ] || { echo "deploy: no backup share mounted — stopping" >&2; exit 1; }
mkdir -p "$bkdir"
backup="$bkdir/portfolio-$(date +%Y%m%d-%H%M%S)-predeploy.db"
# checked on local disk: the backup folder is a share as well, where SQLite can't open it either
local_copy="$manifest.db"
good=0
for try in 1 2 3; do
    cp "$target/data/portfolio.db" "$local_copy"
    ok=$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("pragma integrity_check").fetchone()[0])' "$local_copy" 2>&1) || true
    [ "$ok" = ok ] && { good=1; break; }
    echo "backup copy $try failed its check ($ok) — copying again" >&2
    sleep 2
done
[ "$good" = 1 ] || { echo "deploy: no good production backup made — stopping" >&2; exit 1; }
cp "$local_copy" "$backup"
cmp -s "$local_copy" "$backup" || { echo "deploy: backup did not reach $bkdir intact — stopping" >&2; exit 1; }
printf 'Production backup: %s\n' "$backup"

printf 'Copying Git-tracked working files to %s\n' "$target"
rsync "${args[@]}" ./ "$target/"

echo "Checking production"
for path in login.html agents.md; do
    code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "http://cube:8000/$path")
    printf "/%s: %s\n" "$path" "$code"
    [ "$code" = 200 ] || { echo "deploy: production does not answer /$path" >&2; exit 1; }
done
echo "Copied. If server.py or a module it imports changed, press \"Restart Server\" on the page (admin)."
