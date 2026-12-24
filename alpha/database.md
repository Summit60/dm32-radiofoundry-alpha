<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Summit Radio Designs -->
# Repeater database contributions

The Summit database is intended for offline GPS-based repeater searches on the DM-32UV. No restricted third-party dataset, proprietary codec, radio backup or private submission queue is included in this repository.

## Data sources and accuracy

The repeater database was compiled using AI-assisted research and scraping of publicly available sources where their terms of service permitted it. Some listings may be outdated, incomplete, or inaccurate. Verify frequencies, access settings, and operating status locally before use, and report any corrections.

Only material whose reuse and redistribution are permitted should be included in a public release.

## Report or contribute

Use the [Summit Radio Designs website](https://summitradiodesigns.com/) to find the repeater contribution form, when deployed. Report a missing listing, incorrect information, duplicate, closure, or missing coverage. You can submit a regional UTF-8 CSV that you own or are explicitly permitted to redistribute, including a region outside the US and Canada. See [the optional CSV template](web/repeater-template.csv). Provide data provenance, license/permission, location, RX/TX frequencies, mode and access details. Do not attach a radio backup, codec, credentials or a restricted database to a GitHub issue.

Submissions remain pending for owner review. Acceptance means ready for manual conversion; it does not publish a radio database or change any radio. Approved content must pass conversion, format, duplicate, capacity and version checks before release. Geography in the compact database is approximate, and all settings require verification before use.

## Developer preview

The local implementation includes the contribution page, searchable listing index, bounded CSV intake and authenticated review queue. Run the local preview with Node.js and Python:

```sh
node alpha/backend/preview.mjs
node --test alpha/backend/api.test.mjs alpha/web.test.mjs alpha/p25-plan.test.mjs
```

The local SQLite queue and reviewer token are ignored and must stay private. The preview supports only loopback access. The cloud prototype uses D1 with bounded requests and uploads, indexed lookups, idempotent submissions, explicit consent and reviewer authorization. The 128 KiB / 3,000-row CSV ceiling and daily submission caps are deliberate. The existing site feedback system is independent. Production setup, security review and data redistribution approval are required before opening the service.

Never commit private data, reviewer credentials, production environment settings or generated firmware containing proprietary material. No paid service is required for the initial bounded prototype.
