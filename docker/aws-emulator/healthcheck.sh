#!/bin/bash
# Healthy only after the ready hooks (init/ready.d) have finished, so
# `pnpm dev:up` returns once the buckets, topic and queues exist.
# The image's own check turns healthy after 5 seconds even if hooks still run.
set -eu
exec 3<>/dev/tcp/127.0.0.1/4566
printf 'GET /_floci/init HTTP/1.0\r\nHost: localhost\r\n\r\n' >&3
IFS= read -r -d '' response <&3 || true
[[ $response == "HTTP/1."?" 200"* ]] || exit 1
[[ $response == *'"ready":true'* ]]
