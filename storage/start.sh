#!/bin/sh
# Puts the storage keys from .env into the settings SeaweedFS reads, then starts it.
set -eu
for k in "$S3_ACCESS_KEY" "$S3_SECRET_KEY"; do
    case "$k" in
        "" | *[!0-9a-zA-Z_-]*)
            echo "S3_ACCESS_KEY and S3_SECRET_KEY may only have letters, digits, - and _" >&2
            exit 1
            ;;
    esac
done
sed -e "s/S3_ACCESS_KEY_GOES_HERE/$S3_ACCESS_KEY/" -e "s/S3_SECRET_KEY_GOES_HERE/$S3_SECRET_KEY/" \
    /etc/seaweedfs/s3.template.json >/tmp/s3.json
# volume.max=0: use the whole disk. The default stops at 10 GB of photos and videos.
# minFreeSpace: stop taking uploads before the disk is so full that the database fails too.
exec /entrypoint.sh server -dir=/data -s3 -s3.port=8333 -s3.config=/tmp/s3.json \
    -master.volumeSizeLimitMB=1024 -volume.max=0 -volume.minFreeSpace=1GiB
