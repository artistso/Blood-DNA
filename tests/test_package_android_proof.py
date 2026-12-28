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


def fixture(machine=183, etype=3, interp=packager.INTERP, flags=5):
    header = b"\x7fELF\x02\x01\x01" + bytes(9)
    header += struct.pack("<HHIQQQIHHHHHH", etype, machine, 1, 0x1000, 64, 0, 0, 64, 56, 2, 0, 0, 0)
    data_offset = 64 + 2 * 56
    load = struct.pack("<IIQQQQQQ", 1, flags, data_offset, 0x1000, 0, 1, 1, 4096)
    loader = struct.pack("<IIQQQQQQ", 3, 4, data_offset + 1, 0, 0, len(interp), len(interp), 1)
    return header + load + loader + b"\x00" + interp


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
