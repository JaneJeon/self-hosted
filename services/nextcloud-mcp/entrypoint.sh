#!/bin/sh
set -eu

# The backend has no caller authentication; agentgateway owns access control.
export CALDAV_READ_ONLY=false
read_tools=list_calendars,list_events,get_event,search_events,get_free_busy,list_tasks,get_task
write_tools=create_event,update_event,move_event,delete_event,create_task,update_task,complete_task,delete_task
export CALDAV_ALLOW_TOOLS="$read_tools,$write_tools"
unset CALDAV_CALENDARS CALDAV_DENY_TOOLS CALDAV_TOKEN
: "${CALDAV_URL:=https://nextcloud.janejeon.com}"
export CALDAV_URL

if [ -z "${CALDAV_USERNAME:-}" ] || [ -z "${CALDAV_PASSWORD:-}" ]; then
  echo 'Waiting for Nextcloud credentials' >&2
  while :; do sleep 10; done
fi

node --input-type=module -e '
for (const name of ["CALDAV_USERNAME", "CALDAV_PASSWORD"]) {
  const value = process.env[name];
  if (!value || value !== value.trim()) {
    console.error(`${name} is missing or has surrounding whitespace`);
    process.exit(1);
  }
}
'
exec "$@"
