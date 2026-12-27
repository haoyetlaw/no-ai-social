#!/usr/bin/env bash
# Starts the virtual phone that scripts/android_test.py uses, and waits until it's ready.
# Needs ANDROID_HOME and an Android virtual device called "phone".
set -euo pipefail
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
rm -f "$ANDROID_AVD_HOME"/phone.avd/*.lock
nohup "$ANDROID_HOME/emulator/emulator" -avd phone -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics \
  -gpu swiftshader_indirect "$@" >> emulator.log 2>&1 &
sleep 10
pgrep -f qemu-system > /dev/null || { cat emulator.log; exit 1; }
timeout 300 "$ANDROID_HOME/platform-tools/adb" wait-for-device shell \
  'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'
