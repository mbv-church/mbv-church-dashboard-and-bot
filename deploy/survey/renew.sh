#!/bin/sh
set -eu
umask 077
# Standalone only listens during HTTP-01. No form content on port 80.
while :; do
  certbot certonly --standalone --preferred-profile shortlived \
    --ip-address 5.23.48.25 --cert-name survey --keep-until-expiring \
    --non-interactive --agree-tos --register-unsafely-without-email || {
      echo "Certificate request failed; retry in an hour" >&2
      sleep 3600
      continue
    }
  cd /etc/letsencrypt/live/survey
  if ! cmp -s fullchain.pem /tls/fullchain.pem; then
    cp privkey.pem /tls/key.tmp
    cp fullchain.pem /tls/cert.tmp
    mv /tls/key.tmp /tls/privkey.pem
    mv /tls/cert.tmp /tls/fullchain.pem
    echo "Survey certificate updated"
  fi
  cd /
  sleep 21600
done
