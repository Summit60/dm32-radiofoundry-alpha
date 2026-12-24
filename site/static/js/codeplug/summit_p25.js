// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
import { newChannel, newContact, assignNumbers } from "./model.js";
import { newSystem, setKind, MODE_LIMITS } from "./channelmodes.js";
import { LIMITS } from "./records.js";

export function planP25(model, doc) {
  const fail = message => { throw Error(message); };
  const label = value => typeof value === "string" &&
    /^[ -~]{1,16}$/.test(value) && value === value.trim();
  const uint = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
  const optional = (value, max) => value == null || uint(value, max);
  if (doc?.format !== "summit-p25" || doc.version !== 1 || !label(doc.name) || !label(doc.zone) ||
      !optional(doc.wacn, 0xfffff) || !optional(doc.sysid, 0xfff) ||
      !optional(doc.nac, 0xfff)) fail("Invalid P25 plan version, name, zone or system ID.");
  if (!Array.isArray(doc.sites) || !doc.sites.length || doc.sites.length > 255 ||
      !Array.isArray(doc.talkgroups) || !doc.talkgroups.length ||
      doc.talkgroups.length > LIMITS.zoneChannels) fail("Supply sites and talkgroups for one zone.");
  if ((model.systems ?? []).some(s => s.name === doc.name) ||
      model.zones.some(z => z.name === doc.zone)) fail("System or zone name already exists. Choose new names or edit the existing entries.");
  if (doc.wacn != null && doc.sysid != null && (model.systems ?? []).some(s =>
      s.type === 3 && s.fields?.wacn === doc.wacn && s.fields?.sysid === doc.sysid))
    fail("This WACN and system ID are already programmed. Use the existing system or edit it in the Codeplug Editor.");
  const system = newSystem(model, 3, doc.name);
  system.tx = false;
  Object.assign(system.fields, { wacn: doc.wacn ?? null, sysid: doc.sysid ?? null,
    ccNac: doc.nac ?? null, noReg: true, skipEnc: true });
  for (const [group, site] of doc.sites.entries()) {
    if (!site || !optional(site.rfss, 254) || !optional(site.site, 254) ||
        !Array.isArray(site.controlHz) || !site.controlHz.length ||
        site.controlHz.length > MODE_LIMITS.entries) fail("Invalid site or missing control frequencies.");
    system.entries.push({ cls: 1, group, flags: 0, rfss: site.rfss ?? null, site: site.site ?? null });
    for (const rxHz of new Set(site.controlHz)) {
      if (!Number.isInteger(rxHz) || !((rxHz >= 136e6 && rxHz <= 174e6) ||
          (rxHz >= 400e6 && rxHz <= 480e6))) fail("Control frequency outside the alpha DM-32UV bands.");
      system.entries.push({ cls: 0, group, flags: 0, control: true, rxHz, txHz: 0, iden: 0, chanNo: 0 });
    }
  }
  const channels = [], contacts = [], ids = new Set(), names = new Set();
  for (const tg of doc.talkgroups) {
    if (!tg || !uint(tg.id, 65535) || !tg.id || !label(tg.name) ||
        ids.has(tg.id) || names.has(tg.name)) fail("Invalid or duplicate talkgroup ID or channel name.");
    ids.add(tg.id);
    names.add(tg.name);
    const existing = model.contacts.find(c => c.type === "group" && c.id === tg.id && c.name === tg.name);
    const contact = existing ?? newContact({ name: tg.name, id: tg.id, type: "group" });
    if (!existing) contacts.push(contact);
    const channel = newChannel({ name: tg.name, rxOnly: true, contact });
    setKind(model, channel, 3);
    Object.assign(channel, { system, tagTx: false });
    const rxHz = system.entries.find(entry => entry.control).rxHz;
    Object.assign(channel, { rxHz, txHz: rxHz });
    channels.push(channel);
  }
  const systems = model.systems ?? [];
  if (systems.length >= MODE_LIMITS.systems ||
      system.entries.length + systems.reduce((n, s) => n + s.entries.length, 0) > MODE_LIMITS.entries ||
      model.channels.filter(c => c.kind).length + channels.length > MODE_LIMITS.tags ||
      model.channels.length + channels.length > LIMITS.channels ||
      model.contacts.length + contacts.length > LIMITS.contacts || model.zones.length >= LIMITS.zones)
    fail("Insufficient codeplug space for this plan.");
  return { system, contacts, channels, zone: doc.zone };
}

export function appendP25(model, plan) {
  (model.systems ??= []).push(plan.system);
  assignNumbers(model.systems, MODE_LIMITS.systems);
  model.contacts.push(...plan.contacts);
  assignNumbers(model.contacts, LIMITS.contacts);
  model.channels.push(...plan.channels);
  assignNumbers(model.channels, LIMITS.channels);
  model.zones.push({ name: plan.zone, channels: plan.channels, slot: null });
}
