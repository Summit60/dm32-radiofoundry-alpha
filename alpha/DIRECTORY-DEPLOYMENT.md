# Summit repeater directory (staging)
 
This branch adds a separate directory page, extends the existing moderated intake
API, and supports worldwide compatible repeater imports. No firmware was built or
changed. The production DM32 deployment is newer than this repository's staged
installer HTML: never overwrite the live installer with the older checkout.

## Private loopback test
1. Extract the operational Pass8 archive locally. Run the following commands from
   the repository root (Python 3 and Node 18+).
2. Build a fresh local database, not an existing one:
   `python alpha/backend/import-directory.py <Pass8>/DM32-radio-master.csv alpha/backend/.local-queue.sqlite --private-preview`
3. Optionally generate the installer asset in a separate local staging directory:
   `python alpha/build-directory-assets.py <Pass8>/DM32-radio-master.csv <Pass8>/packs <stage>/repeater-data.local.js --private-preview`
   Use the new packer with this asset. Verify the regional count, capacity and
   exact payload against the Pass8 archive before any USB loading. Do not flash
   an NDA2 file as firmware.
4. Run `node alpha/backend/preview.mjs`, open
   http://127.0.0.1:8788/directory.html and /review.html. The local reviewer token
   is generated automatically; never commit/share it. Keep mixed-rights data
   on loopback, not public hosting. Do not expose the preview port externally.
5. `node --test alpha/backend/api.test.mjs` runs the intake and nearby regressions.

## Public deployment checklist
- Preserve current production deployment and download a backup of the assets
  and existing D1 database (if any). The live /api/config route returned 404
  at the time of this change. Confirm Cloudflare project/account, current build,
  route binding and deployment history in the authenticated deployment workspace.
- Deploy a separate staging Worker + D1 first. Fresh D1: apply schema.sql.
  Existing D1: backup; test 002-global-directory.sql against a disposable copy;
  apply once through the D1 migration mechanism, not to a fresh schema. Review
  tickets/attachments/events are unchanged. Do not replace an existing queue.
- Import only independently cleared data. The original DM32-CC0-master.csv
  (6,199 mode entries from original ARD / Open Repeater own records) is separate
  from the enriched private master (27,099 mode entries). Generate new SQL via
  `python alpha/backend/import-directory.py <Pass8>/DM32-CC0-master.csv <stage>/cc0.sql --public-cc0`.
  The script rejects mixed rights, and INSERT OR IGNORE preserves existing IDs.
  Inspect source rights and the staging row counts before remote import. No
  dataset or credential is tracked in this branch. Do not infer permission
  from public visibility or robots.txt. Keep the full private dataset offline
  until publication scope is granted for each additional source.
- Set the Worker route ONLY to dm32.summitradiodesigns.com/api/* (or the
  established equivalent) and the allowed origin to this subdomain. Protect
  reviewer access with the existing secret and preferably Cloudflare Access;
  configure the existing rate secret, review token and optional invite/email
  settings privately. Verify public intake, reviewer authorization, review
  decision and CSV retrieval before enabling the link. Existing submissions
  remain pending; accepting alone never automatically updates a published radio
  or directory snapshot. A reviewed conversion/import is still required.
- Deploy only directory.html, directory.js, directory.css, database.html and
  database.js (port the isolated country and deep-link changes onto the exact
  live file if it is newer). Add one nav link to the exact current DM32
  installer index. Do not rebuild the main Summit site, overwrite its assets,
  change DNS/root routes, change firmware, or publish stale installer files.
  The stage script gates the directory links behind --directory-enabled.
- Database-only installer update: use an authorized asset and the matching
  packer. Verify region search/pack sizes in a private copy and perform an
  actual hardware test with backup before announcing release. Keep the
  operational US/Canada payload private until cleared. Approved CC0 asset is
  intentionally smaller. The radio bank max is 516,096 bytes and 19,114 mode
  entries. Custom areas remain subject to both limits.
- Smoke-test production installer load, existing navigation, guide, build log,
  main Summit home and pages, directory on mobile and desktop, location opt-in,
  miles/km, correction prefill, add, CSV upload and moderation.
  Rollback: restore prior DM32 asset deployment and Worker version; preserve
  D1 tickets; restore a database backup only if migration itself fails.
