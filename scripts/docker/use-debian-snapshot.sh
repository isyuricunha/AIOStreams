#!/bin/sh
# Keep dependency versions identical between the native build jobs and re-runs.
# Update this reviewed date alongside security fixes; do not mix with live mirrors.
set -eu
. /etc/os-release
case "$ID:$VERSION_CODENAME" in debian:bookworm|debian:trixie) ;; *) exit 1 ;; esac
date=20261207T000000Z
cat > /etc/apt/sources.list.d/debian.sources <<SOURCES
Types: deb
URIs: https://snapshot.debian.org/archive/debian/$date/
Suites: $VERSION_CODENAME $VERSION_CODENAME-updates
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
Check-Valid-Until: no

Types: deb
URIs: https://snapshot.debian.org/archive/debian-security/$date/
Suites: $VERSION_CODENAME-security
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
Check-Valid-Until: no
SOURCES
