// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
import { register } from "./extensions.js";
import { planRnav, appendRnav } from "../codeplug/rnav.js";

import { planP25, appendP25 } from "../codeplug/summit_p25.js";

register({
  async openText(file, name, api) {
    if (file.kind !== "rnav") return false;
    let plan, document;
    try { document = JSON.parse(file.text); }
    catch (e) { api.say(e.message, "bad"); return true; }
    if (document?.format === "summit-p25") {
      try { plan = planP25(api.model, document); }
      catch (e) { api.say(e.message, "bad"); return true; }
      api.confirmDialog(
        "Append " + plan.channels.length + " receive-only P25 channels in " + plan.zone + "?",
        "Append", () => api.change("Import P25 " + name, () => appendP25(api.model, plan)));
      return true;
    }
    try { plan = planRnav(api.model, file.text); }
    catch (e) { api.say(e.message, "bad"); return true; }
    if (!plan.channels.length) { api.say("No supported new channels. DMR needs a color code, one time slot and one numeric talkgroup.", "warn"); return true; }
    api.confirmDialog(
      "Append " + plan.channels.length + " channels in " + plan.zoneCount +
      " zones? " + plan.skipped + " unsupported or duplicate records were skipped.",
      "Append", () => {
        api.change("Import Navigator " + name, () => appendRnav(api.model, plan));
        api.say("Navigator channels appended.", "ok");
      });
    return true;
  },
});
