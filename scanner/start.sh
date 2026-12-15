#!/bin/sh
set -eu

clamd --config-file=/opt/filelink/scanner/clamd.conf &
freshclam --daemon --user=clamav --datadir=/var/lib/clamav
exec python3 -B /opt/filelink/scanner/server.py
