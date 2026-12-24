# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Summit Radio Designs
"""Collect checked, codec-free firmware images into a local installation package."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build_tree", type=Path, help="folder containing build/ and final build logs")
    parser.add_argument("output", type=Path)
    parser.add_argument("--revision", help="source commit, defaults to the current Git revision")
    args = parser.parse_args()
    revision = args.revision or subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    images = {}
    for mode in ("p25", "repeater", "both"):
        for profile in ("full", "v7"):
            key = f"{mode}-{profile}"
            log = args.build_tree / f"final-{key}.log"
            if "stack check dm32: every task fits" not in log.read_text(encoding="utf-8", errors="replace"):
                parser.error(f"no passing stack check for {key}")
            binary = args.build_tree / "build" / f"alpha-{key}" / "rfoundry_dm32.bin"
            images[key] = binary.read_bytes()
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = {"board": "dm32", "revision": revision, "images": {}}
    for key, payload in images.items():
        (args.output / f"dm32-{key}.bin").write_bytes(payload)
        manifest["images"][key] = {"length": len(payload), "sha256": hashlib.sha256(payload).hexdigest()}
    (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    source = Path(__file__).resolve().parents[1]
    for name in ("LICENSE", "AUTHORS", "CONTRIBUTORS"):
        shutil.copyfile(source / name, args.output / name)
    shutil.copytree(source / "LICENSES", args.output / "LICENSES", dirs_exist_ok=True)
    print(f"Wrote {len(images)} images and manifest to {args.output}")


if __name__ == "__main__":
    main()
