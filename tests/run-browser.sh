#!/bin/sh
set -eu
mkdir -p /tmp/test-certs
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -keyout /tmp/test-certs/routing.localtest.me.key \
    -out /tmp/test-certs/routing.localtest.me.crt \
    -subj '/CN=routing.localtest.me' -addext 'subjectAltName=DNS:routing.localtest.me' >/dev/null 2>&1
export UI_TEST_CERT_DIR=/tmp/test-certs
node --test --test-concurrency=1 /tests/RouteMap.Ui.Tests.mjs /tests/RouteMap.Worker.Tests.mjs
