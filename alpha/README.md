<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->

# Summit DM-32UV alpha

This private source snapshot is based on RadioFoundry and the TEST61 working tree over checkpoint
`c85345d58a6fb5ce4e69b68cf5bd40f84e63e201`. The upstream build tree and notices are included. The private
engineering checkpoint remains the home for captures, test results, and decoder research.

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

Current status is a private staging build. The six images still need radio smoke tests, a browser installer, and an approved repeater data package. The
[site and database review](database.md) describes how to run the moderation workflow.

The P25 history label **Unknown caller** means the call had no usable subscriber ID in the history entry.
A numeric ID means one was received. Neither label proves that audio played.
