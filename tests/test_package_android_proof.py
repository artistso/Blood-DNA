import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "package-android-proof.py"
spec = importlib.util.spec_from_file_location("packager", SCRIPT)
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


def fixture(machine=183, etype=3, interp=packager.INTERP, flags=5, phnum=2,
            entry=0x1000, load_filesz=1, load_memsz=1, load_address=0x1000):
    header = b"\x7fELF\x02\x01\x01" + bytes(9)
    header += struct.pack("<HHIQQQIHHHHHH", etype, machine, 1, entry, 64, 0, 0, 64, 56, phnum, 0, 0, 0)
    data_offset = 64 + phnum * 56
    load = struct.pack("<IIQQQQQQ", 1, flags, data_offset, load_address, 0, load_filesz, load_memsz, 4096)
    loader = struct.pack("<IIQQQQQQ", 3, 4, data_offset + 1, 0, 0, len(interp), len(interp), 1)
    return header + load + loader + bytes((phnum - 2) * 56) + b"\x00" + interp


class PackagerTests(unittest.TestCase):
    def test_package_metadata_and_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "input"
            data = fixture()
            binary.write_bytes(data)
            output = Path(tmp) / "out"
            packager.package(binary, output)
            fields = dict(line.split("=", 1) for line in (output / "manifest.properties").read_text().splitlines())
            self.assertEqual(set(fields), {"schema", "kind", "abi", "min_api", "file", "sha256", "compiler"})
            self.assertEqual(fields["sha256"], hashlib.sha256(data).hexdigest())
            self.assertEqual((output / fields["file"]).read_bytes(), data)
            self.assertEqual(json.loads((output / "build-report.json").read_text())["device_execution"], "not_attempted")

    def test_bad_machine_type_interpreter_entry(self):
        for data in (fixture(machine=62), fixture(etype=2), fixture(interp=b"/wrong\x00"), fixture(flags=4), fixture()[:-1], b"not elf"):
            with self.subTest(data=data[:20]), self.assertRaises(ValueError):
                packager.verify_elf(data)

    def test_program_header_bounds(self):
        packager.verify_elf(fixture(phnum=1024))
        with self.assertRaisesRegex(ValueError, "program header table"):
            packager.verify_elf(fixture(phnum=1025))
        with self.assertRaisesRegex(ValueError, "program header table"):
            packager.verify_elf(fixture(phnum=3)[:64 + 2 * 56])

    def test_entry_must_be_file_backed_and_load_sizes_consistent(self):
        packager.verify_elf(fixture(load_memsz=2))
        with self.assertRaisesRegex(ValueError, "entry"):
            packager.verify_elf(fixture(entry=0x1001, load_memsz=2))
        with self.assertRaisesRegex(ValueError, "PT_LOAD"):
            packager.verify_elf(fixture(load_filesz=2, load_memsz=1))
        with self.assertRaisesRegex(ValueError, "truncated"):
            packager.verify_elf(fixture(load_filesz=1000, load_memsz=1000))

    def test_empty_segment_offset_and_size_bounds(self):
        malformed = bytearray(fixture(phnum=3))
        struct.pack_into("<IIQQQQQQ", malformed, 64 + 2 * 56, 4, 0,
                         len(malformed) + 1, 0, 0, 0, 0, 1)
        with self.assertRaisesRegex(ValueError, "truncated"):
            packager.verify_elf(malformed)
        data = fixture()
        packager.verify_elf(data + bytes(packager.MAX_BYTES - len(data)))
        with self.assertRaisesRegex(ValueError, "16 MiB"):
            packager.verify_elf(data + bytes(packager.MAX_BYTES + 1 - len(data)))

    def test_signed_safe_elf_address_subset(self):
        limit = (1 << 63) - 1
        packager.verify_elf(fixture(entry=limit, load_address=limit, load_memsz=limit))
        with self.assertRaisesRegex(ValueError, "program header"):
            packager.verify_elf(fixture(entry=limit + 1, load_address=limit + 1))
        with self.assertRaisesRegex(ValueError, "PT_LOAD"):
            packager.verify_elf(fixture(load_address=limit + 1))
        with self.assertRaisesRegex(ValueError, "PT_LOAD"):
            packager.verify_elf(fixture(load_memsz=limit + 1))

    def test_duplicate_interpreter_rejected(self):
        malformed = bytearray(fixture(phnum=3))
        malformed[64 + 2 * 56 : 64 + 3 * 56] = malformed[64 + 56 : 64 + 2 * 56]
        with self.assertRaisesRegex(ValueError, "exactly one"):
            packager.verify_elf(malformed)

    def test_existing_output_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp) / "input"
            binary.write_bytes(fixture())
            output = Path(tmp) / "out"
            output.mkdir()
            existing = output / "sentinel"
            existing.write_text("keep me")
            with self.assertRaises(FileExistsError):
                packager.package(binary, output)
            self.assertEqual(existing.read_text(), "keep me")


if __name__ == "__main__":
    unittest.main()
