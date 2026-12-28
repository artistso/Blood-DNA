#!/bin/sh
# Pinned host-to-Android proof. This does NOT run the compiler on Android.
set -eu
die() { printf 'Blood-DNA: %s\n' "$*" >&2; exit 1; }
[ "$#" -le 1 ] || die "usage: $0 [new-output-directory]"
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
out=${1:-"$root/out/android-arm64"}
case "$out" in /*) ;; *) out="$PWD/$out";; esac
[ ! -e "$out" ] && [ ! -L "$out" ] || die "output already exists: $out (choose a new directory)"
command -v blood >/dev/null || die 'install Blood 0.0.24 first'
command -v python3 >/dev/null || die 'Python 3 required for verification'
export BLOOD_TOOLCHAIN=local BLOOD_TOOLCHAIN_AUTO=0 BLOOD_CALLS=off
version=$(blood --version)
version_line=$(printf '%s\n' "$version" | head -n 1)
case "$version_line" in "blood 0.0.24"|"blood 0.0.24 "*) ;; *) die "expected blood 0.0.24, got: $version";; esac
: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to Android NDK r27d (27.3.13750724)}"
ANDROID_NDK_HOME=$(CDPATH= cd -- "$ANDROID_NDK_HOME" && pwd -P)
export ANDROID_NDK_HOME
[ -f "$ANDROID_NDK_HOME/source.properties" ] || die 'NDK source.properties is missing'
grep -Eq '^Pkg.Revision[[:space:]]*=[[:space:]]*27\.3\.13750724[[:space:]]*$' "$ANDROID_NDK_HOME/source.properties" || die 'expected Android NDK r27d (27.3.13750724)'
unset BLOOD_CC
mkdir -p -- "$(dirname -- "$out")"
tmp=$(mktemp -d "$(dirname -- "$out")/.dna-hello.XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$tmp/src"
cp "$root/examples/hello/main.blood" "$root/examples/hello/package.blood" "$tmp/src/"
(
    cd "$tmp/src"
    blood test
    blood build --target android-arm64 -o "$tmp/hello-android-arm64"
)
python3 "$root/scripts/package-android-proof.py" "$tmp/hello-android-arm64" "$tmp/package"
python3 - "$tmp/package/build-report.json" <<'PY'
import json
from pathlib import Path
import sys
p = Path(sys.argv[1])
report = json.loads(p.read_text())
report.update(host_tests="passed", cross_compilation="passed", elf_validation="passed")
p.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
PY
cp "$root/LICENSE" "$root/NOTICE.md" "$tmp/package/"
cp -R "$root/licenses" "$tmp/package/"
[ ! -e "$out" ] && [ ! -L "$out" ] || die "output appeared while building: $out"
mv -- "$tmp/package" "$out"
printf 'DNA Android proof packaged: %s\n' "$out"
cat "$out/manifest.properties"
printf '\nDevice execution: not attempted.\n'
