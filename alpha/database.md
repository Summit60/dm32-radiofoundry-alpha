<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->

# Repeater database submissions and updates

The live Summit Radio Designs feedback form sends a JSON bug or suggestion to a Cloudflare Worker and returns
a reference ID. Its public JavaScript shows a message, email, honeypot and diagnostics. The visible form
has no repeater lookup, file attachment, moderation status or database publishing workflow. The Worker source,
account plan and storage bindings were not available to this inspection.

## Private alpha intake

Use the existing suggestion form for individual requests. Put the request type at the beginning of the message.
Include a source or verification note and a reply address if you want a response.

- **Add repeater** — Country, subdivision, locality, callsign, RX and TX frequencies as heard/set by the
  radio, mode, and known access tones or digital parameters. Include coordinates for nearby search and the
  source or listing permission.
- **Fix repeater** — Find the existing entry in the approved regional data by callsign, locality and
  frequency. Include its listing ID if available, its current values and only the proposed corrections.
- **Submit regional database** — Send the country, data source, record count, format, license/permission
  and a description through the existing form. Arrange private transfer of the CSV after receiving a
  response. Do not send a radio backup, firmware, or access keys.

## Site implementation

Add a dedicated **Repeater Database** page on summitradiodesigns.com. Reuse the feedback notifications
and give every submission a separately stored ticket with a status. Search an index of published listings
by callsign, region or frequency. Fix prepopulates the current record and records its stable ID and published
version. Add opens a blank record after showing possible duplicates. Bulk upload accepts a documented CSV
with explicit units, country, coordinates, RX/TX, mode, access parameters and redistribution terms.
Preserve source provenance, validate rows and duplicates, and put files in private quarantine.

Use a private reviewer queue with accept, reject and request-changes actions. Show a before/after diff,
flag listings changed since the proposal, and generate a new regional package only after approval.
Validate format/capacity, identify package version and compatible firmware and publish a checksum with the
approved package. Keep the previous approved regional package available for rollback. Firmware updates,
codeplug imports and repeater DB updates are independent operations. Do not automatically serve any
submitted file to a radio. A compatible file is not proof of redistribution rights.

Cloudflare Workers Free and D1 Free are plausible for a small invite-only review queue. D1's free
limits documented at review were 5 million rows read and 100,000 written per day, with 500 MB per database.
Keep uploaded bytes in private object storage separately from the ticket row. Confirm R2 availability,
billing setup and quotas in the Summit account. Start with a small per-file limit and rate limits; batch larger
imports away from the request handler. The current feedback form can handle the manual intake even without
the new storage bindings. No plan upgrade is established as necessary by this public review.

- [Live Summit site](https://summitradiodesigns.com/)
- [Live feedback script](https://summitradiodesigns.com/feedback.js)
- [Workers quotas](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

Production forms, upload storage and the reviewer interface are deployment work. No live submissions
were sent and the site was not changed.
