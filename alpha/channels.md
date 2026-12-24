<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->

# Bring your own P25 channel set

1. Look up the system in a source you are permitted to use. An official system owner, a public system directory,
   or your own verified programming notes can supply the relevant values. Record the source and its date.
2. Find the site you can receive, its primary and alternate **control** frequencies, WACN and system ID.
   Record RFSS, site ID, and the **control-channel** NAC if verified. Only gather the clear talkgroups you want,
   with their decimal IDs. Ignore voice frequencies for this import. Confirm the site operates in the supported
   DM-32UV bands. The importer allows 136–174 MHz and 400–480 MHz.
3. Copy the selected values and prompt below into GPT. Keep your complete radio backup, IDs unrelated to
   the channel list, credentials, and keys on your own computer.
4. Compare the generated file against your source. Run the editor from this repository under Linux or WSL using
   `python -m pip install -r site/requirements.txt` and `python site/build.py --serve`. Open its Codeplug Editor
   in Chrome or Edge.
5. Read the **target radio** and save that backup. Open the `.rnav` file, confirm the append preview, and
   check **Problems**, **Systems**, and the new **Zone**. Confirm the system has registration and transmit
   disabled and that every channel is RX-only. Save a draft first, then write and verify on the radio.

## Copy this prompt into GPT

> Turn only the P25 site and clear talkgroups I provide into one Summit P25 plan file. Output JSON only,
> with format "summit-p25", version 1, name and zone as unique ASCII labels of at most 16 characters,
> wacn, sysid and nac as decimal integers or null if unverified, sites as a list of objects with rfss,
> site and controlHz, and talkgroups as a list of objects with id and name. Convert stated hexadecimal
> IDs to decimal and control frequencies given in MHz to integer Hz. Never guess a number, a control
> frequency, a band plan, an encryption status, or a talkgroup. If a required value is missing, ask me
> before outputting the file. Use only clear talkgroups. Preserve distinctions when abbreviating names.
> Omit frequencies outside 136–174 and 400–480 MHz and report them before producing the file.

Save the JSON as `my-area.rnav`. The following values are illustrative.

```json
{
  "format": "summit-p25",
  "version": 1,
  "name": "Example System",
  "zone": "Example RX",
  "wacn": null,
  "sysid": null,
  "nac": null,
  "sites": [{"rfss": 1, "site": 2, "controlHz": [453100000, 453200000]}],
  "talkgroups": [{"id": 101, "name": "Example Dispatch"}]
}
```

## Reuse an already programmed radio

If the donor runs compatible RadioFoundry firmware, read it with the editor and save a copy **locally**.
Copy only the desired system/site and talkgroup fields into the workflow above, then read the target and
append. This preserves the recipient's unrelated channels and settings and gives each radio its own identity.
The editor can also write a complete compatible donor codeplug to a prepared target, but that replaces existing
programming and can carry settings or secrets. Reserve that for an intentional full transfer, using a sanitized
file and a target backup. For a stock donor, use the stock migration procedure to extract supported channels
first. A stock import cannot supply P25 trunking records it never stored.
