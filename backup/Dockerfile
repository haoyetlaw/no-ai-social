# The same Postgres version as the database, plus rclone for photos and videos.
FROM postgres:17-alpine
RUN apk add --no-cache rclone && rclone version
COPY --chmod=755 backup.sh /usr/local/bin/backup
ENTRYPOINT ["backup"]
CMD ["now"]
