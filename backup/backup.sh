#!/bin/sh
# Backs up the database and every photo, video and audio file, and brings them back.
#
#   now              back up now, and prove the database copy can be restored
#   loop             back up every night at BACKUP_HOUR (UTC)
#   list             show the database copies
#   restore <file>   replace the live data with a copy (the app must be stopped)
#   fetch            download the off-site copy to this server
#
# /backups/db             one file per backup, kept for BACKUP_KEEP_DAYS
# /backups/media          every stored file, as it is now
# /backups/media-removed  files deleted since, kept for BACKUP_KEEP_DAYS
#
# Copies made before 27 December 2026 are /backups/db-….sql.gz or .sql, without photos. They can be
# restored too.
#
# With OFFSITE_* set, db and media are also copied, encrypted, to other storage.
set -eu
umask 077

DIR=/backups
STATUS=/status
KEEP=${BACKUP_KEEP_DAYS:-14}
HOUR=${BACKUP_HOUR:-3}
HOUR=${HOUR#0}
HOUR=${HOUR:-0}
export PGHOST=${PGHOST:-db} PGUSER=${PGUSER:-social} PGPASSWORD=$POSTGRES_PASSWORD
DB=${PGDATABASE:-social}
unset PGDATABASE

export RCLONE_CONFIG=/tmp/rclone.conf
: >"$RCLONE_CONFIG"
# Give up on storage that doesn't answer within minutes, not hours.
export RCLONE_CONTIMEOUT=15s RCLONE_LOW_LEVEL_RETRIES=3 RCLONE_RETRIES=2
export RCLONE_CONFIG_STORE_TYPE=s3 RCLONE_CONFIG_STORE_PROVIDER=Other \
    RCLONE_CONFIG_STORE_ENDPOINT="$S3_ENDPOINT" RCLONE_CONFIG_STORE_REGION=us-east-1 \
    RCLONE_CONFIG_STORE_ACCESS_KEY_ID="$S3_ACCESS_KEY" \
    RCLONE_CONFIG_STORE_SECRET_ACCESS_KEY="$S3_SECRET_KEY" \
    RCLONE_CONFIG_STORE_FORCE_PATH_STYLE=true
MEDIA="store:$S3_BUCKET"

say() { echo "$(date -u +%H:%M:%S) $*"; }
die() {
    echo "$*" >&2
    echo "$*" >/tmp/reason
    exit 1
}
sql() { psql -X -q -t -A -v ON_ERROR_STOP=1 "$@"; }
# rclone without its "config file" chatter. --use-server-modtime saves a request per file.
copy() { rclone --log-level ERROR --use-server-modtime --transfers 8 "$@"; }

report() { # <name>, with the text on stdin
    cat >"$STATUS/$1.new"
    chmod 644 "$STATUS/$1.new"
    mv "$STATUS/$1.new" "$STATUS/$1"
}

offsite_on() { [ -n "${OFFSITE_BUCKET:-}" ]; }
offsite_setup() {
    for v in OFFSITE_ENDPOINT OFFSITE_ACCESS_KEY OFFSITE_SECRET_KEY OFFSITE_PASSPHRASE; do
        eval "[ -n \"\${$v:-}\" ]" || die "OFFSITE_BUCKET is set but $v is empty"
    done
    [ ${#OFFSITE_PASSPHRASE} -ge 20 ] || die "OFFSITE_PASSPHRASE must have at least 20 characters"
    export RCLONE_CONFIG_OFFSITE_TYPE=s3 RCLONE_CONFIG_OFFSITE_PROVIDER=Other \
        RCLONE_CONFIG_OFFSITE_ENDPOINT="$OFFSITE_ENDPOINT" \
        RCLONE_CONFIG_OFFSITE_REGION="${OFFSITE_REGION:-us-east-1}" \
        RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$OFFSITE_ACCESS_KEY" \
        RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$OFFSITE_SECRET_KEY" \
        RCLONE_CONFIG_OFFSITE_FORCE_PATH_STYLE=true \
        RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
    RCLONE_CONFIG_SEALED_PASSWORD=$(rclone obscure "$OFFSITE_PASSPHRASE")
    export RCLONE_CONFIG_SEALED_PASSWORD RCLONE_CONFIG_SEALED_TYPE=crypt \
        RCLONE_CONFIG_SEALED_REMOTE="offsite:$OFFSITE_BUCKET/human"
}
# Which server the off-site copy belongs to, or nothing when there is none yet. A failure to
# look, or a wrong passphrase, must never pass for "none yet".
offsite_id() {
    all=$(rclone --log-level ERROR lsf "offsite:$OFFSITE_BUCKET/human" 2>/tmp/err) || {
        grep -q "directory not found" /tmp/err || die "Can't reach the off-site storage: $(tail -1 /tmp/err)"
        all=""
    }
    [ -n "$all" ] || return 0
    rclone --log-level ERROR cat sealed:current/server-id 2>/dev/null | grep . ||
        die "The off-site copy can't be opened. Is OFFSITE_PASSPHRASE the one it was made with?"
}

# Restores a copy into a database of its own, so a broken one is noticed and never goes live.
load() { # <file> <database>
    PGOPTIONS="-c client_min_messages=warning" sql -d postgres -c "DROP DATABASE IF EXISTS $2"
    sql -d postgres -c "CREATE DATABASE $2"
    case "$1" in
        # Made on Windows, these have an extra character at the end of each line.
        *.sql) tr -d '\r' <"$1" | sql -d "$2" >/dev/null ;;
        *.sql.gz) gunzip -t "$1" && gunzip -c "$1" | tr -d '\r' | sql -d "$2" >/dev/null ;;
        *) pg_restore --exit-on-error --no-owner -d "$2" "$1" ;;
    esac
    [ "$(sql -d "$2" -c 'SELECT count(*) > 0 FROM _sqlx_migrations')" = t ] || die "$1 has no app data in it"
    sql -d "$2" -c "SELECT (SELECT count(*) FROM users) || ' accounts, ' || (SELECT count(*) FROM posts) || ' posts, ' || (SELECT count(*) FROM messages) || ' messages'"
}

now() {
    mkdir -p "$DIR/db" "$DIR/media" "$DIR/media-removed"
    [ -s "$DIR/server-id" ] || head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$DIR/server-id"

    # Backing up a wiped server must not wear away the backup. Storage that was backed up before
    # has this small file in it; when it's gone, so is everything else.
    marker=backup-marker.txt
    found=$(rclone --log-level ERROR lsf "$MEDIA" --include "/$marker") || die "Can't read the photo storage"
    if [ -z "$found" ]; then
        [ ! -e "$DIR/media/$marker" ] ||
            die "This server's storage was wiped, so the backups were left alone. Bring them back with scripts/restore.sh, or move the backups folder away to start fresh"
        echo "Shows the backup that this storage is the one it knows." | rclone --log-level ERROR rcat "$MEDIA/$marker"
    fi

    stamp=$(date -u +%Y%m%d-%H%M%S)
    file="$DIR/db/db-$stamp.dump"

    say "Saving the database"
    rm -f "$DIR"/db/*.part
    pg_dump -Fc -d "$DB" -f "$file.part"
    say "Checking that the copy can be restored"
    found=$(load "$file.part" backup_check)
    sql -d postgres -c "DROP DATABASE backup_check"
    mv "$file.part" "$file"
    say "The copy restores fine: $found"

    say "Saving photos and videos"
    copy sync "$MEDIA" "$DIR/media" --backup-dir "$DIR/media-removed/$stamp"

    # Old copies go, but the newest three always stay.
    ls -1 "$DIR/db" | grep '\.dump$' | sort -r | tail -n +4 | while read -r f; do
        find "$DIR/db/$f" -mtime "+$KEEP" -delete
    done
    find "$DIR/media-removed" -mindepth 1 -maxdepth 1 -type d -mtime "+$KEEP" -exec rm -rf {} +

    # The admin dashboard reads these.
    date +%s | report ok
    if offsite_on; then
        say "Copying to the off-site storage"
        offsite_setup
        theirs=$(offsite_id)
        mine=$(cat "$DIR/server-id")
        if [ -n "$theirs" ] && [ "$theirs" != "$mine" ]; then
            die "The off-site copy is from another server. Bring it back first (scripts/restore.sh --offsite), or use another bucket"
        fi
        # Goes first, so a copy cut short still says whose it is.
        copy copyto "$DIR/server-id" sealed:current/server-id
        copy sync "$DIR/db" sealed:current/db
        copy sync "$DIR/media" sealed:current/media --backup-dir "sealed:removed/$stamp"
        cutoff=$(date -u -d "@$(($(date +%s) - KEEP * 86400))" +%Y%m%d-%H%M%S)
        rclone --log-level ERROR lsf --dirs-only sealed:removed 2>/dev/null | tr -d / | while read -r d; do
            [ "$(printf '%s\n%s\n' "$d" "$cutoff" | sort | head -n 1)" = "$cutoff" ] ||
                rclone --log-level ERROR purge "sealed:removed/$d"
        done
        date +%s | report offsite
    else
        rm -f "$STATUS/offsite"
    fi
    rm -f "$STATUS/error"
    say "Done: backups/db/db-$stamp.dump and $(du -sh "$DIR/media" | cut -f1) of files"
}

# Runs one backup at a time and leaves a note for the admin dashboard when it fails.
guarded_now() {
    mkdir -p "$DIR"
    chmod 755 "$STATUS"
    rm -f /tmp/reason
    flock -n "$DIR/.lock" true || die "Another backup is still running. Try again when it's done"
    if ! flock -n "$DIR/.lock" "$0" run; then
        [ -s /tmp/reason ] || echo "See: docker compose logs backup" >/tmp/reason
        report error </tmp/reason
        echo "The backup failed" >&2
        return 1
    fi
}

loop() {
    trap "exit 0" TERM INT
    say "Backing up every day at $HOUR:00 UTC"
    tried=0
    while :; do
        t=$(date +%s)
        ok=$(cat "$STATUS/ok" 2>/dev/null || echo 0)
        # At the set hour, and also when the last good one is over a day old (a first start, a
        # server that was off, a failure). A failure is retried every hour.
        due=0
        [ "$(date -u +%-H)" = "$HOUR" ] && [ $((t - ok)) -gt 7200 ] && due=1
        [ $((t - ok)) -gt 90000 ] && due=1
        [ -e "$STATUS/error" ] && due=1
        if [ $due = 1 ] && [ $((t - tried)) -gt 3600 ]; then
            # Right after the first start, the app may still be making its tables.
            if sql -d "$DB" -c "SELECT 1 FROM users LIMIT 1" >/dev/null 2>&1; then
                tried=$t
                "$0" now || true
            fi
        fi
        sleep 60 &
        wait $!
    done
}

list() {
    ls -1 "$DIR/db" 2>/dev/null | grep '\.dump$' | sort -r | while read -r f; do
        echo "$f  $(du -h "$DIR/db/$f" | cut -f1)"
    done
    ls -1 "$DIR" 2>/dev/null | grep -E '^db-.*\.sql(\.gz)?$' | sort -r | while read -r f; do
        echo "$f  $(du -h "$DIR/$f" | cut -f1)  (from an older version: no photos or videos in it)"
    done
}

restore() {
    name=$(basename "${1:?Which copy? Run: list}")
    file="$DIR/db/$name"
    case "$name" in *.sql | *.sql.gz) file="$DIR/$name" ;; esac
    [ -f "$file" ] || die "There is no backup called $name. Run this without a name to see them all"
    busy=$(sql -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE datname = '$DB'")
    [ "$busy" = 0 ] || die "The app is still using the database. Stop it first: docker compose stop api"

    say "Loading $name next to the live database"
    found=$(load "$file" restore_new)
    say "It has $found"

    say "Bringing back photos and videos"
    # Files deleted after this copy was made, then everything else.
    when=${name#db-}
    when=${when%.dump}
    case "$name" in *.sql | *.sql.gz) when=0 ;; esac # nothing says which photos it needs
    : >/tmp/returned
    ls -1 "$DIR/media-removed" 2>/dev/null | sort | while read -r d; do
        if [ "$(printf '%s\n%s\n' "$when" "$d" | sort | head -n 1)" = "$when" ]; then
            copy copy "$DIR/media-removed/$d" "$MEDIA"
            (cd "$DIR/media-removed/$d" && find . -type f ! -path './sealed/*' | sed 's|^\.|/media|') >>/tmp/returned
        fi
    done
    copy copy "$DIR/media" "$MEDIA"
    # Some of those were deleted for good before this copy was made. The app looks at each one a day
    # from now, and deletes it again if nothing shows it.
    # Not when files have an address of their own (PUBLIC_MEDIA_URL): then these wouldn't be recognised.
    if [ "$(sql -d restore_new -c "SELECT to_regclass('media_trash') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM media WHERE url LIKE 'http%')")" = t ]; then
        sql -d restore_new -c "COPY media_trash (url) FROM STDIN" </tmp/returned
    fi

    old="before_restore_$(date -u +%Y%m%d_%H%M%S)"
    sql -d postgres -1 -c "ALTER DATABASE $DB RENAME TO $old" -c "ALTER DATABASE restore_new RENAME TO $DB"
    say "Done. The data from before is still in the database \"$old\"."
    say "Once you're happy, remove it: docker compose exec db dropdb -U social $old"
}

fetch() {
    offsite_on || die "OFFSITE_BUCKET is not set in .env"
    offsite_setup
    theirs=$(offsite_id)
    [ -n "$theirs" ] || die "The off-site storage has no backup"
    mkdir -p "$DIR"
    if [ -s "$DIR/server-id" ] && [ "$(cat "$DIR/server-id")" != "$theirs" ]; then
        # Copies this new server made of itself would only get in the way.
        aside="$DIR/set-aside-$(date -u +%Y%m%d-%H%M%S)"
        mkdir "$aside"
        for d in db media media-removed server-id; do
            [ ! -e "$DIR/$d" ] || mv "$DIR/$d" "$aside/"
        done
        say "This server's own copies are now in backups/$(basename "$aside")"
    fi
    say "Downloading the off-site copy"
    copy copy sealed:current/db "$DIR/db"
    copy copy sealed:current/media "$DIR/media"
    printf %s "$theirs" >"$DIR/server-id"
    say "Downloaded"
}

case "${1:-now}" in
    now) guarded_now ;;
    run) now ;;
    loop) loop ;;
    list) list ;;
    restore) restore "${2:-}" ;;
    fetch) fetch ;;
    *) die "Unknown command: $1 (now, list, restore, fetch or loop)" ;;
esac
