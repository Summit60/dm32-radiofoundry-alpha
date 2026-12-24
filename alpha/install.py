# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Summit Radio Designs
"""Select and verify a Summit alpha image, then use the stock-compatible RF flasher."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("p25", "repeater", "both"))
    parser.add_argument("profile", choices=("full", "v7"))
    parser.add_argument("--package", type=Path, default=ROOT / "build" / "alpha-package")
    parser.add_argument("--codec-from", type=Path, help="supported stock file supplied by the tester")
    parser.add_argument("--port", help="programming cable port, such as COM11")
    parser.add_argument("--flash", action="store_true", help="write the firmware after the loader's checks")
    args = parser.parse_args()

    key = f"{args.mode}-{args.profile}"
    package = args.package.resolve()
    image = package / f"dm32-{key}.bin"
    try:
        manifest = json.loads((package / "manifest.json").read_text(encoding="utf-8"))
        entry = manifest["images"][key]
        if manifest["board"] != "dm32":
            raise ValueError("package is for another radio")
        payload = image.read_bytes()
        if len(payload) != entry["length"] or hashlib.sha256(payload).hexdigest() != entry["sha256"]:
            raise ValueError("firmware image does not match its manifest")
    except (OSError, KeyError, ValueError) as error:
        parser.exit(2, f"Image verification failed: {error}\n")
    print(f"Verified DM-32UV {key}, {manifest['revision']}, {len(payload)} bytes.", flush=True)
    if args.codec_from is None:
        if args.flash:
            parser.error("--flash needs --codec-from with the supported stock file")
        return 0

    command = [sys.executable, str(ROOT / "tools" / "dm32_migrate.py"), "flash",
               "--image", str(image), "--codec-from", str(args.codec_from.resolve())]
    if args.port:
        command += ["--port", args.port]
    if not args.flash:
        command.append("--dry-run")
    return subprocess.run(command, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
