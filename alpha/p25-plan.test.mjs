// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
import test from "node:test";
import assert from "node:assert/strict";
import { empty, encode, decode } from "../site/static/js/codeplug/model.js";
import { planP25, appendP25 } from "../site/static/js/codeplug/summit_p25.js";

const document = { format: "summit-p25", version: 1, name: "Example P25",
  zone: "Example RX", wacn: 12345, sysid: 123, nac: null,
  sites: [{ rfss: 1, site: 2, controlHz: [453100000, 453200000] }],
  talkgroups: [{ id: 101, name: "Example Dispatch" }] };

test("P25 plan survives CPS encoding with no registration and transmit disabled", () => {
  const model = empty();
  const plan = planP25(model, document);
  assert.equal(model.channels.length, 0);
  appendP25(model, plan);
  const reread = decode(encode(model));
  assert.equal(reread.systems[0].fields.noReg, true);
  assert.equal(reread.systems[0].fields.skipEnc, true);
  assert.equal(reread.systems[0].tx, false);
  assert.equal(reread.systems[0].entries[1].rxHz, 453100000);
  assert.equal(reread.channels[0].kind, 3);
  assert.equal(reread.channels[0].tagTx, false);
  assert.equal(reread.channels[0].rxOnly, true);
  assert.equal(reread.channels[0].contact.id, 101);
  assert.equal(reread.zones[0].channels[0], reread.channels[0]);
  assert.throws(() => planP25(model, document), /already exists/);
});

test("rejects unsupported frequencies and duplicate talkgroups", () => {
  assert.throws(() => planP25(empty(), { ...document,
    sites: [{ controlHz: [853100000] }] }), /outside/);
  assert.throws(() => planP25(empty(), { ...document,
    talkgroups: [...document.talkgroups, ...document.talkgroups] }), /duplicate/);
});
