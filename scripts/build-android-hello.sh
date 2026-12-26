#!/bin/sh
# Build examples/hello for android-arm64. Needs blood on PATH and
# ANDROID_NDK_HOME pointing at an NDK API 28+ install.
set -eu
cd "$(dirname "$0")/../examples/hello"
blood test
blood build --target android-arm64 -o hello-android-arm64
file hello-android-arm64
