// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
import { newChannel, newContact, assignNumbers } from "./model.js";
import { parseTone } from "./fields.js";
import { LIMITS } from "./records.js";

export function planRnav(model, text) {
  const doc = JSON.parse(text);
  if (doc.format !== "summit-rnav" || doc.version !== 1 || !Array.isArray(doc.records))
    throw Error("Unsupported Navigator file.");
  if (doc.records.length > 10000) throw Error("Too many input records.");
  const channels = [], contacts = [], contactMap = new Map(model.contacts.filter(c => c.type === "group").map(c => [c.id,c]));
  const key = c => [c.rxHz,c.txHz,c.mode,c.mode === "dmr" ? c.colorCode : "",c.mode === "dmr" ? c.timeslot : "",c.mode === "dmr" ? (c.contact?.id || "") : ""].join("/");
  const seen = new Set(model.channels.map(key));
  let skipped = 0;
  const tone = v => {
    if (v == null || /^(?:|0(?:\.0+)?|none|off|csq|carrier)$/i.test(String(v).trim())) return "";
    return parseTone(v);
  };
  const integer = (v,lo,hi) => /^\d+$/.test(String(v ?? "").trim()) && Number(v)>=lo && Number(v)<=hi;
  for (const r of doc.records) {
    if (!r || !Number.isFinite(r.rx) || !Number.isFinite(r.tx)) { skipped++; continue; }
    const rxHz = Math.round(r.rx * 1e6), txHz = Math.round(r.tx * 1e6);
    const inBand = hz => hz >= 136e6 && hz <= 174e6 || hz >= 400e6 && hz <= 480e6;
    if (!inBand(rxHz) || !inBand(txHz)) { skipped++; continue; }
    const name = String(r.call || (r.rx + " MHz")).slice(0, LIMITS.name);
    let c;
    if (r.dmr === true) {
      // Require an unambiguous slot and talkgroup. Never guess network settings.
      const tg = String(r.talkgroups ?? "").trim();
      if (!integer(r.cc,0,15) || !integer(r.slots,1,2) || !integer(tg,1,0xffffff)) { skipped++; continue; }
      let contact = contactMap.get(Number(tg));
      if (!contact) {
        contact = newContact({name:("TG " + tg).slice(0,LIMITS.name),id:Number(tg),type:"group"});
        contactMap.set(Number(tg),contact); contacts.push(contact);
      }
      c = newChannel({name,rxHz,txHz,mode:"dmr",colorCode:Number(r.cc),timeslot:Number(r.slots),contact});
    } else if (r.fm === true) {
      const txTone = tone(r.tone), rxTone = tone(r.decode);
      if (txTone === null || rxTone === null || (r.dcs && !/^(?:0|none|off)$/i.test(String(r.dcs)))) { skipped++; continue; }
      c = newChannel({name,rxHz,txHz,txTone,rxTone,mode:"fm",bw:12.5});
    } else { skipped++; continue; }
    const k = key(c);
    if (seen.has(k)) { skipped++; continue; }
    seen.add(k); channels.push(c);
  }
  // Discard contacts created solely for skipped duplicate channels.
  const used = new Set(channels.map(c=>c.contact));
  const requiredContacts = contacts.filter(c=>used.has(c));
  const zoneCount = Math.ceil(channels.length / LIMITS.zoneChannels);
  if (channels.length > LIMITS.channels-model.channels.length ||
      zoneCount > LIMITS.zones-model.zones.length ||
      requiredContacts.length > LIMITS.contacts-model.contacts.length)
    throw Error("Insufficient channel, contact or zone space. Select fewer records.");
  return { channels, contacts:requiredContacts, skipped, zoneCount };
}
export function appendRnav(model, plan) {
  model.contacts.push(...plan.contacts);
  assignNumbers(model.contacts,LIMITS.contacts);
  model.channels.push(...plan.channels);
  assignNumbers(model.channels,LIMITS.channels);
  for (let i=0;i<plan.channels.length;i+=LIMITS.zoneChannels)
    model.zones.push({name:("Navigator " + (1+i/LIMITS.zoneChannels)).slice(0,LIMITS.name),
      channels:plan.channels.slice(i,i+LIMITS.zoneChannels),slot:null});
}
