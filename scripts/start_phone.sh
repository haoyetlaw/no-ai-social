#!/usr/bin/env bash
# Starts the virtual phone that scripts/android_test.py uses, and waits until it's ready.
# Needs ANDROID_HOME and an Android virtual device called "phone".
set -euo pipefail
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
rm -f "$ANDROID_AVD_HOME"/phone.avd/*.lock
nohup "$ANDROID_HOME/emulator/emulator" -avd phone -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics \
  -memory 4096 -gpu swiftshader_indirect "$@" >> emulator.log 2>&1 &
sleep 10
pgrep -f qemu-system > /dev/null || { cat emulator.log; exit 1; }
timeout 300 "$ANDROID_HOME/platform-tools/adb" wait-for-device shell \
  'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'
# Kept outside the phone, so it says what happened even when the phone itself stops answering.
nohup sh -c 'while pgrep -f qemu-system; do "$0" logcat -T 1; sleep 1; done' "$ANDROID_HOME/platform-tools/adb" >> phone.log 2>&1 &
nohup sh -c 'while pgrep -f qemu-system; do date -u +%T; "$0" shell "grep -E \"MemTotal|MemAvail|SwapFree\" /proc/meminfo; uptime"; sleep 5; done' \
  "$ANDROID_HOME/platform-tools/adb" >> phone-memory.log 2>&1 &
