<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->
# What's different?

This is **Summit Radio Designs' unofficial DM-32UV alpha**, not an official RadioFoundry release and not a replacement for the original Baofeng firmware. RadioFoundry is the complete foundation; Summit adds optional modules. The upstream implementation is credited throughout and its licensing and authorship notices are retained.

## Comparison

| Capability | Factory firmware | Upstream RadioFoundry reference | Summit alpha |
|---|---|---|---|
| Foundation | Manufacturer firmware | Original RadioFoundry UI, radio stack and codeplug tools | Same RadioFoundry foundation, with Summit additions |
| P25 | Manufacturer capabilities | RadioFoundry's supported P25 functionality varies by build | Optional Summit trunked-monitoring changes and receive-only P25 plan importer; experimental |
| Offline GPS repeater discovery | Not supplied by this project | Summit extension not part of the referenced official install flow | Optional Nearby Repeaters, filters, regional selection, compact database, channel save and on-radio search |
| Browser setup | Manufacturer programming workflow | RadioFoundry installer and editor | Progressive task selection, three full firmware combinations, database-only and P25 append tasks, mandatory verified backup |
| Repeater data | User's existing channels | User programming | Optional regional database, local browse/details, correction submissions and owner moderation |
| Lab diagnostics | Not applicable | Upstream normal tools | Summit research controls compiled out; research remains in separate private development repository |

The table describes project-level changes, not an exhaustive factory firmware specification. The manufacturer firmware is not part of this repository. Upstream features and availability may change; use [RadioFoundry documentation](https://radiofoundry.org/) for its official capabilities.

## Provenance and versions

- RadioFoundry reference: [`ba948d3d`](https://github.com/RadioFoundry/RadioFoundry/commit/ba948d3dbdb913c2df8ea6aee1910611db89c24a), committed December 19, 2026 at 11:17 PM Eastern (December 20 UTC).
- Summit alpha build: December 24, 2026, firmware source [`84a534f`](https://github.com/Summit60/dm32-radiofoundry-alpha/commit/84a534f96c8a5e13240b7749a33c7a55f3a0c463). The web installer and docs can change independently of firmware.
- Original Summit snapshot: `9f5c668`. This repository began as a source snapshot, not a Git fork with a shared upstream history. The exact original upstream pull time is not recorded. Do not treat a diff between the first Summit commit and current HEAD as a complete upstream diff.
- [Changes since the Summit snapshot](https://github.com/Summit60/dm32-radiofoundry-alpha/compare/9f5c668...main).

## Where to review the changes

| Area | Paths |
|---|---|
| P25 monitoring | `core/` P25 implementation, `site/static/js/codeplug/summit_p25.js`, `alpha/channels.md` |
| Nearby database and UI | `core/nearby/`, `core/ui/ui_nearby.c`, `alpha/web/repeater-packer.js`, `alpha/web/region-map.js` |
| Build profiles | `alpha/build.sh`, `alpha/profile15-full.args`, `alpha/profile15-v7.args` |
| Installer and backup | `alpha/web/installer.js`, `alpha/web/backup-verify.js`, `alpha/web/wizard.js`, `alpha/stage_web.py` |
| Contribution workflow | `alpha/backend/`, `alpha/web/database.html`, `alpha/web/review.html` |

## Release status

Six codec-free builds (three feature choices, Full and v7) passed build and stack checks. Only Full is staged by the browser installer. Thirteen offline tests passed; smoke tests on an actual radio and interrupted-write recovery validation remain outstanding. This is experimental software, not a stable or safety-of-life radio system. Keep a complete verified backup and use the official recovery procedure. No unauthorized repeater dataset or radio-owned codec is distributed.
