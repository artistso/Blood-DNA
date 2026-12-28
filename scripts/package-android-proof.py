#!/usr/bin/env python3
"""Package only a verified Android arm64 PIE. No device execution is implied."""
import hashlib
import json
from pathlib import Path
import struct
import sys

FILE = "libblood_program.so"
MAX_BYTES = 16 * 1024 * 1024
MAX_PROGRAM_HEADERS = 1024
MAX_SIGNED_ELF_VALUE = (1 << 63) - 1
INTERP = b"/system/bin/linker64\x00"


def verify_elf(data: bytes) -> None:
    # ELF64, little-endian, current version; ET_DYN is necessary for Android PIE.
    if len(data) > MAX_BYTES:
        raise ValueError("proof exceeds 16 MiB")
    if len(data) < 64 or data[:7] != b"\x7fELF\x02\x01\x01":
        raise ValueError("expected little-endian ELF64")
    header = struct.unpack_from("<HHIQQQIHHHHHH", data, 16)
    etype, machine, version, entry, phoff = header[:5]
    ehsize, phentsize, phnum = header[7:10]
    if (etype, machine, version, ehsize, phentsize) != (3, 183, 1, 64, 56):
        raise ValueError("expected Android AArch64 ET_DYN ELF")
    if not 1 <= entry <= MAX_SIGNED_ELF_VALUE or not 1 <= phnum <= MAX_PROGRAM_HEADERS or phoff < 64 or phoff + phentsize * phnum > len(data):
        raise ValueError("invalid ELF program header table")
    interpreters = 0
    executable_entry = False
    for i in range(phnum):
        ptype, flags, offset, vaddr, _, filesz, memsz, _ = struct.unpack_from(
            "<IIQQQQQQ", data, phoff + i * phentsize
        )
        if offset > len(data) or filesz > len(data) - offset:
            raise ValueError("truncated ELF segment")
        if ptype == 3:
            interpreters += 1
            if interpreters != 1 or filesz != len(INTERP) or data[offset : offset + filesz] != INTERP:
                raise ValueError("expected exactly one Android linker64 interpreter")
        if ptype == 1:
            if vaddr > MAX_SIGNED_ELF_VALUE or memsz > MAX_SIGNED_ELF_VALUE or filesz > memsz:
                raise ValueError("invalid PT_LOAD segment")
            if flags & 1 and vaddr <= entry and entry - vaddr < filesz:
                executable_entry = True
    if interpreters != 1 or not executable_entry:
        raise ValueError("expected Android linker64 PIE executable with executable entry")


def package(binary: Path, output: Path) -> None:
    if binary.is_symlink() or not binary.is_file():
        raise ValueError("binary must be a regular file")
    with binary.open("rb") as f:
        data = f.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("proof exceeds 16 MiB")
    verify_elf(data)
    digest = hashlib.sha256(data).hexdigest()
    output.mkdir()
    executable = output / FILE
    executable.write_bytes(data)
    executable.chmod(0o755)
    (output / "manifest.properties").write_text(
        "schema=plasma-dna-artifact-v1\n"
        "kind=android-pie\n"
        "abi=arm64-v8a\n"
        "min_api=28\n"
        f"file={FILE}\n"
        f"sha256={digest}\n"
        "compiler=0.0.24\n",
        encoding="utf-8",
    )
    report = {
        "schema": "plasma-dna-build-report-v1",
        "compiler_repository": "anomalyco/blood",
        "compiler_version": "0.0.24",
        "ndk_revision": "27.3.13750724",
        "target": "android-arm64",
        "entrypoint": "hello.main",
        "binary": FILE,
        "sha256": digest,
        "size_bytes": len(data),
        "elf": {"class": 64, "machine": "AArch64", "type": "ET_DYN", "interpreter": "/system/bin/linker64"},
        "device_execution": "not_attempted",
    }
    (output / "build-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: package-android-proof.py BINARY NEW_DIRECTORY")
    try:
        package(Path(sys.argv[1]), Path(sys.argv[2]))
    except (ValueError, OSError, struct.error) as exc:
        sys.exit(f"Blood-DNA: {exc}")
