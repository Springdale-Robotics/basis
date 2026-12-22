#!/usr/bin/env bash
#
# Deletes old Basis version folders (#128). Each is close to 1 GB, and nothing
# used to remove them, so a box reached 38 GB of them.
#
# The updater (installer-commands.ts, "update-self") runs the NEW release's
# copy of this script as the basis user, right after staging the new version
# and before switching to it:
#
#   prune-old-versions.sh <current-link> <new-version>
#
# It keeps the version <current-link> points to (still running, and the
# rollback target if the new one fails) and <new-version>, and deletes every
# other folder in the versions directory beside <current-link>. So a box
# holds the running version plus the previous one.
#
# This runs as the basis user, who owns the version folders, on purpose: the
# root-run post-update watchdog can't be changed by an update (a file the
# basis user could rewrite must not run as root), so a cleanup there never
# reached existing boxes.
#
# It deletes nothing when the layout isn't what the updater makes: current not
# a plain versions/<name> link to a real folder, or a name that isn't plain.
# It never follows symlinks and never leaves the versions folder's filesystem.
# It always exits 0: a failed cleanup must not fail an update.
set -u

CURRENT_LINK="${1:-}"
NEW_VERSION="${2:-}"

say() { echo "Old versions: $*"; }

plain_name() {
  case "$1" in ''|.|..|*/*) return 1 ;; esac
  return 0
}

if [ -z "$CURRENT_LINK" ] || ! plain_name "$NEW_VERSION"; then
  say "not removing anything (usage: prune-old-versions.sh <current-link> <new-version>)"
  exit 0
fi

current=$(readlink "$CURRENT_LINK" 2>/dev/null || true)
case "$current" in
  versions/*) keep_cur=${current#versions/}; keep_cur=${keep_cur%/} ;;
  *) keep_cur="" ;;
esac
if ! plain_name "$keep_cur"; then
  say "not removing anything: current points at '$current', not a versions/ folder"
  exit 0
fi

versions_dir="$(dirname "$CURRENT_LINK")/versions"
for keep in "$keep_cur" "$NEW_VERSION"; do
  if [ ! -d "$versions_dir/$keep" ] || [ -L "$versions_dir/$keep" ]; then
    say "not removing anything: $versions_dir/$keep is not a folder"
    exit 0
  fi
done

removed=0
for d in "$versions_dir"/*; do
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  name=$(basename "$d")
  [ "$name" = "$keep_cur" ] && continue
  [ "$name" = "$NEW_VERSION" ] && continue
  if rm -rf --one-file-system -- "$d"; then
    say "removed $name"
    removed=$((removed + 1))
  else
    say "could not fully remove $name"
  fi
done
[ "$removed" -eq 0 ] && say "none to remove (keeping $keep_cur and $NEW_VERSION)"
exit 0
