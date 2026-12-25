<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->

# Summit DM-32UV alpha

This alpha source snapshot is based on RadioFoundry and the TEST61 working tree over checkpoint
`c85345d58a6fb5ce4e69b68cf5bd40f84e63e201`. The upstream build tree and notices are included. The private
engineering checkpoint remains the home for captures, test results, and decoder research.
The verified original RadioFoundry Full reference is [ba948d3d](https://github.com/RadioFoundry/RadioFoundry/commit/ba948d3dbdb913c2df8ea6aee1910611db89c24a), committed December 19, 2026 at 11:17 PM ET (December 20 UTC). The source snapshot checkpoint is December 23 and this alpha was built December 24; the exact original pull timestamp is not recorded.

See [what changed compared with upstream and factory firmware](CHANGELOG.md).

## Pick a firmware build

| Choice | P25 trunked receive | Repeater Search |
| --- | --- | --- |
| `p25` | Yes | No |
| `repeater` | No | Yes |
| `both` | Yes | Yes |

Each choice is a complete firmware image. Regular RadioFoundry features remain available as allowed by
the board profile. Pick the same hardware/build profile used by the working firmware. Ask the maintainer
if it is unknown. Never infer a hardware profile from a port number.

Build from Linux or WSL with the RadioFoundry C-SKY toolchain on PATH.

```sh
bash alpha/build.sh p25 full
bash alpha/build.sh repeater full
bash alpha/build.sh both full
```

Use `v7` in place of `full` for that profile. Output is in `build/alpha-MODE-PROFILE/`. The build and stack
checks do not flash a radio. The build output without a codec requires the supported local codec-preserving
install route or a tester-supplied stock file. See [DM-32UV installation and recovery](../docs/user/19-moving-from-stock-dm32.md).
Keep a verified working image and back up the radio's codeplug and settings before an alpha update.

## Guided browser installer (local staging)

Open [the staging site](web/index.html) in desktop Chrome or Edge. The installer now reuses the
previous direct loader's normal radio programming transport, with no research image or lab controls.
The three Full choices are staged automatically from the verified package:

```sh
python alpha/stage_web.py build/alpha-package
python alpha/bundle_codeplug.py
node --test alpha/web.test.mjs alpha/p25-plan.test.mjs
```

Run the first command after replacing build outputs and generating the local package with
`alpha/package.py`. It verifies all three Full images before staging them, generates the internal
catalog and browser-compatible assets, and retains verified previous Full fingerprints for upgrades.
Testers do not choose a manifest or firmware file. The browser follows the RadioFoundry install sequence: choose the task and build, connect/read and identify current firmware automatically, back up, install, verify, and then program optional data. It verifies the selected asset before connecting, checks DM-32UV hardware and protected flash boundaries before writing, and requires both complete program and data memory backups in the upstream RadioFoundry backup ZIP format. The saved ZIP must match its original SHA-256 before installing; there is no skip option. The programming layer independently rechecks the actual saved file rather than trusting a confirmation flag. The review screen includes battery/cable readiness, safe operation, backup privacy and interrupted-write warnings adapted from the bundled upstream installer documentation. The browser verifies the image, bootloader and codec after writing. Full data flash restore is separate from the standard program-memory restore and requires bench validation. The starting firmware revision and Full/V7 profile are not an allowlist gate. The existing RadioFoundry installation, functional codec and programming cable remain prerequisites; unsupported hardware is rejected.

The staged wizard supports firmware install, database-only update, and receive-only P25 append.
Repeater selection uses private local source data, counts per mode, a custom polygon and the actual
compressed package size. It writes only through Nearby protocol 4 and verifies inventory. P25 plan
imports use the regular CPS editor's transport and encoder; the user supplies their own plan,
rather than uploading a full codeplug to a server. A fresh read after a firmware restart guards
against changes before appending. No codeplug, codec, or radio backup is uploaded. The private
dataset and generated firmware assets are excluded from Git and must not be publicly published
without approval. The live ticket/review service remains separate and is not deployed.

The Summit site must reveal the questions and options as they become relevant, not show one large
configuration form. No radio writes occur until the final review and explicit confirmation.

1. Ask what the tester wants to do: install or change alpha features, update a repeater database only,
   manage channels only, or contribute repeater data. Keep the latter three independent of firmware flashing.
2. For firmware, offer exactly P25 only, Repeater Search only, or both. Connect/read the target radio,
   identify its supported board/build profile, installed app, codeplug and existing data, and confirm the
   profile with the tester if ambiguous. Stop if incompatible. Offer a local backup and recovery path;
   never upload the radio backup or proprietary codec.
3. If Repeater Search is selected, ask which modes (FM, DMR, YSF, P25, NXDN) and which geographic area
   (US, Canada, both, or a custom drawn region). Use only approved source data. Preview selected counts,
   actual packed database bytes, capacity, remaining space and version. Narrow the selection if oversized.
   Ask whether to keep or replace the existing repeater database, independently of the channel set.
4. If P25 is selected, ask whether a compatible P25 system is already programmed. Offer to keep it,
   append another system, or import the tester's own plan/codeplug. Make append/preserve the default.
   Replacing channels or a system requires explicit selection and a comparison preview. Check for
   duplicate systems, channels and talkgroups, supported frequencies, valid parameters and available
   system/channel/zone capacity. Keep unrelated records and settings; do not silently overwrite them.
   Imported P25 monitoring channels are RX-only, with registration disabled. Allow firmware-only installation
   without a new system file.
5. Show a final preflight summary: detected profile, selected verified firmware and checksum, features added
   or removed, exact data sizes/capacities, channel and database changes, backups, and what will remain intact.
   Validate each storage area separately against the real target profile. Block on any mismatch, unsupported
   image, overflow, or unresolved destructive change. Let testers go back without losing selections.
6. After confirmation, use the supported existing codec-preserving flasher/programmer, verify each independent
   operation and reconnect before writing data. Show progress and stop safely on a failure; do not retry a
   destructive write blindly. Verify the image and data, reboot, and show a completion/recovery summary.

Keep the wizard, approved firmware downloads and permitted static data client-side wherever practical.
Run region selection, size calculation, file parsing, codeplug merge, manifests and USB operations locally
in the browser. Limit access to private alpha assets to invited testers; do not publish restricted data
or codecs as unrestricted static files. The ticket service is separate from the install path.

## Install and smoke test

The command-line selector verifies the chosen image and defaults to an offline check. A maintainer
packages the six build outputs and logs with `alpha/package.py`.

```sh
python alpha/install.py p25 full
python alpha/install.py repeater full
python alpha/install.py both full
```

Supply `--codec-from PATH` to dry-run the stock-file codec merge and loader checks. Add `--flash`
only for a deliberate firmware write after the backup and profile checks below.

1. Confirm the board/profile and version. Save the current firmware, radio backup and codeplug locally.
2. Choose one firmware flavor. Use the documented DM-32UV update/recovery procedure. Verify the image and
   reconnect after the update before adding data. Preserve the existing codeplug and calibration.
3. With `p25` or `both`, [build or reuse a channel set](channels.md). Confirm RX-only and no registration.
   Check an in-band P25 site with a clear talkgroup, including a short call and one longer call.
4. With `repeater` or `both`, load an approved regional database separately. Confirm nearby results and
   review the actual RX and TX frequencies and access details before using an imported repeater channel.
5. Reboot, confirm both the codeplug and expected behavior, and record the build hash and profile, selected
   modes, region and symptoms. Exercise recovery once on a bench unit before inviting external testers.

Alpha builds compile without the lab sample/PCM capture, voice timeline, leased DSP controls, UART rate probes or diagnostic menu. The serial link remains available for normal programming and database updates.

Current status is experimental alpha staging. The six images still need radio smoke tests, the browser installer needs bench validation (including backup/recovery), and public distribution needs an approved repeater data package. The
[site and database review](database.md) describes how to run the moderation workflow.

The P25 history label **Unknown caller** means the call had no usable subscriber ID in the history entry.
A numeric ID means one was received. Neither label proves that audio played.
