#!/bin/sh
# At startup (as root): open the class disk with the key in the System keychain.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
. "$(dirname "$0")/class.conf"
mount | grep -q " on $VOLUME " && exit 0
security find-generic-password -a "$VOLUME_NAME" -s tlda-class-volume -w /Library/Keychains/System.keychain |
  diskutil apfs unlockVolume "$VOLUME_NAME" -stdinpassphrase
