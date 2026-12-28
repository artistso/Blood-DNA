#!/usr/bin/env python3
"""Probe pinned NDK stub exports and link availability; never execute target output."""
import argparse
import json
from pathlib import Path
import re
import shlex
import struct
import subprocess
import tempfile

REVISION = "27.3.13750724"
APIS = (28, 29, 30, 34)
INTRODUCED = {"copy_file_range": 34, "getloadavg": 29, "memfd_create": 30, "dlinfo": None}
DECLARATIONS = {
    "copy_file_range": "extern ssize_t copy_file_range(int, off64_t *, int, off64_t *, size_t, unsigned int);",
    "getloadavg": "extern int getloadavg(double *, int);",
    "memfd_create": "extern int memfd_create(const char *, unsigned int);",
    "dlinfo": "extern int dlinfo(void *, int, void *);",
}
SOURCES = {
    "bionic_api_history": "https://android.googlesource.com/platform/bionic/+/HEAD/docs/status.md",
    "bionic_public_libdl_map": "https://android.googlesource.com/platform/bionic/+/refs/heads/main/libdl/libdl.map.txt",
    "bionic_copy_file_range_declaration": "https://android.googlesource.com/platform/bionic/+/main/libc/include/unistd.h",
    "failed_full_link": "https://github.com/artistso/Blood-DNA/actions/runs/52340201963",
}
DYN_SYMBOL = re.compile(r"^\s*\d+:\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(\S+)")


def dynamic_names(output):
    """Return (defined, undefined) names, removing ELF symbol version suffixes."""
    defined, undefined = set(), set()
    for line in output.splitlines():
        m = DYN_SYMBOL.match(line)
        if m:
            index, raw_name = m.groups()
            name = raw_name.split("@", 1)[0]
            (undefined if index == "UND" else defined).add(name)
    return defined, undefined


def run_logged(args, path):
    proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, errors="replace", timeout=20, check=False)
    path.write_text(f"$ {shlex.join(map(str, args))}\nexit_code={proc.returncode}\n{proc.stdout}",
                    encoding="utf-8")
    return proc


def read_symbols(readelf, obj, log):
    result = run_logged([str(readelf), "--dyn-syms", "--wide", str(obj)], log)
    if result.returncode:
        raise RuntimeError(f"readelf failed: {obj}; see {log}")
    return dynamic_names(result.stdout)


def source_for(symbol):
    # A volatile function-pointer relocation forces the linker to resolve this
    # one symbol without calling it. Manual declarations bypass availability
    # annotations so a compiler front-end rejection cannot masquerade as
    # evidence of missing linker symbols. These executables are NEVER run.
    return ("#ifndef _GNU_SOURCE\n#define _GNU_SOURCE\n#endif\n#include <stddef.h>\n#include <sys/types.h>\n"
            + DECLARATIONS[symbol] + "\n"
            + f"static __typeof__(&{symbol}) volatile probe_ref = &{symbol};\n"
            + "int main(void) { return probe_ref == 0; }\n")


def probe(ndk, out):
    props = (ndk / "source.properties").read_text(encoding="utf-8")
    if not re.search(r"^Pkg.Revision\s*=\s*" + re.escape(REVISION) + r"\s*$", props, re.M):
        raise ValueError("Expected NDK r27d, SDK revision " + REVISION)
    toolchain = ndk / "toolchains/llvm/prebuilt/linux-x86_64"
    readelf = toolchain / "bin/llvm-readelf"
    libroot = toolchain / "sysroot/usr/lib/aarch64-linux-android"
    if not readelf.is_file():
        raise ValueError("Expected Linux x86_64 NDK toolchain")
    out.mkdir()
    logs = out / "logs"
    logs.mkdir()
    rows = []
    issues = []
    with tempfile.TemporaryDirectory(prefix="dna-abi-probe-") as tmp:
        work = Path(tmp)
        for api in APIS:
            compiler = toolchain / f"bin/aarch64-linux-android{api}-clang"
            exports = {}
            for lib in ("libc", "libdl"):
                library = libroot / str(api) / f"{lib}.so"
                exports[lib], _ = read_symbols(readelf, library, logs / f"api{api}-{lib}.txt")
            for symbol, introduced in INTRODUCED.items():
                expected = introduced is not None and api >= introduced
                stem = f"api{api}-{symbol}"
                src, obj, elf = (work / f"{stem}.{suffix}" for suffix in ("c", "o", "elf"))
                src.write_text(source_for(symbol), encoding="utf-8")
                # Separate compilation and linking: a front-end failure is a test
                # error, never accepted as an expected unavailable symbol.
                (logs / f"{stem}.c").write_text(source_for(symbol), encoding="utf-8")
                compiled = run_logged([str(compiler), "-std=c11", "-Wall", "-Wextra", "-Werror",
                                       "-O0", "-fPIE", "-c", str(src), "-o", str(obj)],
                                      logs / f"{stem}-compile.txt")
                linked = None
                imported = False
                elf_aarch64_pie = False
                undefined_symbol = False
                if compiled.returncode == 0:
                    linked = run_logged([str(compiler), "-pie", "-Wl,--no-undefined", str(obj),
                                         "-ldl", "-o", str(elf)], logs / f"{stem}-link.txt")
                    if linked.returncode == 0:
                        _, imports = read_symbols(readelf, elf, logs / f"{stem}-imports.txt")
                        imported = symbol in imports
                        with elf.open("rb") as stream:
                            header = stream.read(64)
                        elf_aarch64_pie = (len(header) == 64
                            and header[:7] == b"\x7fELF\x02\x01\x01"
                            and struct.unpack_from("<HH", header, 16) == (3, 183))
                    else:
                        undefined_symbol = bool(re.search(
                            r"undefined symbol:\s*"
                            + re.escape(symbol) + r"(?![A-Za-z0-9_])",
                            linked.stdout))
                libc = symbol in exports["libc"]
                libdl = symbol in exports["libdl"]
                matched = (compiled.returncode == 0
                           and (libc or libdl) == expected
                           and linked is not None
                           and ((linked.returncode == 0 and imported and elf_aarch64_pie)
                                if expected else (linked.returncode != 0 and undefined_symbol)))
                row = {"api": api, "symbol": symbol, "expected_available": expected,
                       "exported_libc": libc, "exported_libdl": libdl,
                       "compile_exit_code": compiled.returncode,
                       "link_exit_code": linked.returncode if linked else None,
                       "linked_import_verified": imported, "elf_aarch64_pie": elf_aarch64_pie,
                       "undefined_symbol_diagnostic": undefined_symbol, "matches_expected": matched,
                       "execution": "not_attempted"}
                rows.append(row)
                if not matched:
                    issues.append(stem)
                print(f"{api}\t{symbol}\tlibc={libc}\tlibdl={libdl}\t"
                      f"compile={compiled.returncode}\tlink={row['link_exit_code']}\tmatch={matched}",
                      flush=True)
    result = {"schema": "plasma-android-abi-probe-v1", "ndk_revision": REVISION,
              "target": "AArch64 Android", "source_links": SOURCES,
              "execution": "not_attempted", "rows": rows, "mismatches": issues,
              "result": "passed" if not issues else "failed"}
    (out / "report.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    columns = ["api", "symbol", "expected_available", "exported_libc", "exported_libdl",
               "compile_exit_code", "link_exit_code", "linked_import_verified",
               "elf_aarch64_pie", "undefined_symbol_diagnostic", "matches_expected", "execution"]
    (out / "matrix.tsv").write_text("\t".join(columns) + "\n" +
        "\n".join("\t".join(str(row[c]) for c in columns) for row in rows) + "\n", encoding="utf-8")
    return 1 if issues else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ndk", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="new receipt directory")
    args = parser.parse_args()
    return probe(args.ndk.resolve(), args.out.resolve())


if __name__ == "__main__":
    raise SystemExit(main())
