#!/bin/sh
set -eu

owner="$(stat -c '%u:%g' /certificates)"
exec su-exec "$owner" /bin/sh /app/generate.sh
