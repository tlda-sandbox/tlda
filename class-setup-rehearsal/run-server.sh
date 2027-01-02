#!/bin/sh
# Start the class server (class-server-astra's start command). launchd restarts it if it exits.
set -eu
umask 077
. "$(dirname "$0")/class.conf"
term=$CLASS_ROOT/$TERM_NAME
[ -d "$CLASS_ROOT/app/current/server" ] || { sleep 30; exit 0; }
if [ -f "$term/started" ] && [ ! -f "$term/classroom.db" ]; then echo "the class database is missing; not starting an empty one" >&2; sleep 60; exit 1; fi
cd "$CLASS_ROOT/app/current/server"
export HOST=127.0.0.1 PORT
TLDA_TOKEN_AGENT=$(cat "$CLASS_ROOT/config/token"); export TLDA_TOKEN_AGENT
export TLDA_CONFIG_DIR="$CLASS_ROOT/config"
export TLDA_CLASSROOM_DB="$term/classroom.db"
export TLDA_CLASSROOM_FILES_DIR="$term/files"
export TLDA_CLASSROOM_ROOMS_DIR="$term/rooms"
export TLDA_CLASSROOM_CLIENT_LOG="$term/logs/client.log"
export TLDA_CLASSROOM_READER_URLS="$READER_URLS"
export TLDA_CLASSROOM_PASSKEY_DEPLOYMENT="$DEPLOYMENT"
[ -f "$CLASS_ROOT/pages/current/manifest.json" ] && export TLDA_CLASSROOM_PUBLICATION_MANIFEST="$CLASS_ROOT/pages/current/manifest.json"
[ -f "$term/classroom.db" ] && touch "$term/started"
exec "$NODE" --import tsx classroom-server.mjs --i-am-tlda-cli >>"$term/logs/server.log" 2>&1
