# SPDX-License-Identifier: MIT
"""Stage the three verified Full alpha images; no firmware building or radio access."""
from pathlib import Path
import argparse, base64, hashlib, json

ROOT = Path(__file__).resolve().parent
def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("package", nargs="?", type=Path, default=ROOT.parent / "build/alpha-package")
    args = p.parse_args()
    manifest = json.loads((args.package / "manifest.json").read_text())
    if manifest["board"] != "dm32":
        raise ValueError("not DM32 firmware")
    images = {}
    for mode in ("p25", "repeater", "both"):
        key = mode + "-full"
        data = (args.package / ("dm32-" + key + ".bin")).read_bytes()
        entry = manifest["images"][key]
        if len(data) != entry["length"] or hashlib.sha256(data).hexdigest() != entry["sha256"] or not 0 < len(data) <= 0xdc000:
            raise ValueError("invalid image: " + key)
        images[mode] = (data, entry)
    out = ROOT / "web/firmware"
    out.mkdir(exist_ok=True)
    for mode, (data, entry) in images.items():
        name = "dm32-" + mode + "-full"
        (out / (name + ".bin")).write_bytes(data)
        (out / (name + ".js")).write_text("window.SUMMIT_IMAGE = " + json.dumps(base64.b64encode(data).decode("ascii")) + ";\n", encoding="utf-8")
    # Carry forward verified Full fingerprints so a future release can update
    # radios installed by an earlier release without accepting unknown profiles.
    previous = []
    old_catalog = out / "catalog.js"
    if old_catalog.exists():
        old = json.loads(old_catalog.read_text(encoding="utf-8").removeprefix("const FIRMWARE_CATALOG = ").strip().removesuffix(";"))
        previous = old.get("previousFull", []) + [
            {"length": entry["length"], "sha": entry["sha256"]}
            for entry in old["images"].values()
        ]
    unique = {entry["sha"]: entry for entry in previous}
    for _, entry in images.values():
        unique.pop(entry["sha256"], None)
    catalog = {"revision": manifest["revision"], "images": {mode: entry for mode, (_, entry) in images.items()},
               "previousFull": list(unique.values())}
    (out / "catalog.js").write_text("const FIRMWARE_CATALOG = " + json.dumps(catalog) + ";\n", encoding="utf-8")
    print("Staged three verified Full firmware images.")
if __name__ == "__main__":
    main()
