#!/bin/sh
set -eu

if [ -z "${CALDAV_USERNAME:-}" ] || [ -z "${CALDAV_PASSWORD:-}" ]; then
  echo 'Waiting for Nextcloud credentials' >&2
  while :; do sleep 10; done
fi

for value in "$CALDAV_USERNAME" "$CALDAV_PASSWORD"; do
  case "$value" in
    [[:space:]]* | *[[:space:]])
      echo 'CALDAV_USERNAME or CALDAV_PASSWORD has surrounding whitespace' >&2
      exit 1
      ;;
  esac
done

export NEXTCLOUD_HOST="${NEXTCLOUD_HOST:-https://nextcloud.janejeon.com}"
export NEXTCLOUD_USERNAME="$CALDAV_USERNAME" NEXTCLOUD_PASSWORD="$CALDAV_PASSWORD"
unset CALDAV_USERNAME CALDAV_PASSWORD

# These two can delete a whole calendar, or many events with one filter.
export MCP_DISABLED_TOOLS=nc_calendar_manage_calendar,nc_calendar_bulk_operations
export METRICS_ENABLED=false

# The server refuses a request whose Origin header is not listed. The gateway
# passes on whatever the client sent.
export MCP_ALLOWED_ORIGINS=https://claude.ai,https://chatgpt.com

# The server has no caller authentication; agentgateway owns access control.
# An empty host listens on both IPv4 and IPv6.
exec nextcloud-mcp-server run --host '' --port 8080 \
  --enable-app calendar --enable-app webdav
