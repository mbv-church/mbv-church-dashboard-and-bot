#!/bin/sh
set -eu
until [ -s /tls/fullchain.pem ]; do sleep 3; done
(
  old=$(cksum /tls/fullchain.pem)
  while sleep 300; do
    new=$(cksum /tls/fullchain.pem)
    if [ "$new" != "$old" ] && nginx -t && nginx -s reload; then old=$new; fi
  done
) &
exec nginx -g 'daemon off;'
