// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Copyright (c) 2026 Summit Radio Designs
#include "config.h"
#if CONFIG_NEARBY
#include "ui_nav.h"
#include "nearby/nearby.h"
#include "position/position.h"
#include "aprs/aprs_fmt.h"
#include "hal_time.h"
#include "fmt.h"
#include "radio/tones.h"
#include <string.h>

#define RESULTS 10u
#define CACHE_RESULTS 40u
#define SCAN_BLOCK 32u
static nearby_scan_t scan_raw[SCAN_BLOCK];
static uint16_t scan_first, scan_count;
static nearby_db_t db;
typedef struct { uint32_t meters; uint16_t index; } hit_t;
static hit_t hits[CACHE_RESULTS];
// A boundary is needed only between groups of four pages, not after every page.
static hit_t fences[(NEARBY_MAX_RECORDS + CACHE_RESULTS - 1u) / CACHE_RESULTS] RFOUNDRY_COLD_RAM;
static uint16_t page, remaining, cache_start;
static position_fix_t origin;
static uint16_t cursor, scan_end, selected, matched;
static uint8_t count, filter_mode, filter_band, filter_range = 1, source;
static nearby_record_t chosen;
typedef struct { char name[17]; uint8_t mode, state; } near_label_t;
static near_label_t labels[CACHE_RESULTS];
static char chosen_name[17];
static void near_labels_tick(void);
static bool near_page_ready(void);
static void near_labels_reset(void) { memset(labels, 0, sizeof labels); }
static uint8_t chosen_access = 255;
static char tg_text[9];
static uint8_t code_row;
static uint32_t group_offsets[128], note_start;
static uint16_t group_count;
static const uint16_t ranges[] = { 10, 25, 50, 100, 200 };
static bool searching, present;
static int32_t latitude_limit, longitude_limit;
// Conservative spherical bounding box. The chord bound on cos(latitude)
// avoids trigonometry per record and cannot exclude points inside the radius.
static void search_bounds(void)
{
    int64_t radius = (int64_t)ranges[filter_range] * 1609 + 2;
    int64_t delta = (radius * 10000000 + 109999) / 110000;
    latitude_limit = (int32_t)delta;
    int64_t abs_lat = origin.lat < 0 ? -(int64_t)origin.lat : origin.lat;
    int64_t polar = 900000000 - abs_lat - delta;
    int64_t lon = polar > 0 ? (delta * 900000000 + polar - 1) / polar : 1800000000;
    longitude_limit = (int32_t)(lon > 1800000000 ? 1800000000 : lon);
}
static bool in_bounds(int32_t lat, int32_t lon)
{
    int64_t dlat = (int64_t)lat - origin.lat;
    int64_t dlon = (int64_t)lon - origin.lon;
    if (dlat < 0) dlat = -dlat;
    if (dlon < 0) dlon = -dlon;
    if (dlon > 1800000000LL) dlon = 3600000000LL - dlon;
    return dlat <= latitude_limit && dlon <= longitude_limit;
}
static uint32_t refresh_at;

// Sorted databases mark the first compact record's spare high bit.
// Older databases remain valid and take the full scan path.
static bool latitude_window(int32_t low, int32_t high, uint16_t *start, uint16_t *end)
{
	uint8_t raw[NEARBY_LEGACY_BYTES], stride;
	nearby_scan_t r;
	if (!db.count || !nearby_read_block(&db, 0, 1, raw, &stride) ||
	    stride != NEARBY_RECORD_BYTES || !(raw[19] & 0x80u))
		return false;
	uint16_t l = 0, h = db.count;
	while (l < h) {
		uint16_t m = l + (h - l) / 2;
		if (!nearby_scan_block(&db, m, 1, false, &r) || !r.valid) return false;
		if (r.lat < low) l = m + 1; else h = m;
	}
	*start = l;
	l = 0; h = db.count;
	while (l < h) {
		uint16_t m = l + (h - l) / 2;
		if (!nearby_scan_block(&db, m, 1, false, &r) || !r.valid) return false;
		if (r.lat <= high) l = m + 1; else h = m;
	}
	*end = l;
	return true;
}
static void begin_page(void)
{
	cursor = count = matched = remaining = 0;
	scan_count = 0;
	near_labels_reset();
	searching = source != POSITION_SRC_NONE && present;
	scan_end = db.count;
	if (searching) {
		search_bounds();
		int64_t lo = (int64_t)origin.lat - latitude_limit;
		int64_t hi = (int64_t)origin.lat + latitude_limit;
		if (lo < -900000000) lo = -900000000;
		if (hi > 900000000) hi = 900000000;
		uint16_t first = 0, last = db.count;
		if (latitude_window((int32_t)lo, (int32_t)hi, &first, &last)) {
			cursor = first;
			scan_end = last;
		}
	}
	refresh_at = hal_millis();
	ui_frame()->focus = ui_frame()->top = 0;
	ui_dirty();
}
static void near_start(void) { page = cache_start = 0; source = position_fix(&origin, hal_millis()); present = nearby_db(&db); begin_page(); }
bool ui_nearby_searching(void) { return ui_frame()->scr == SCR_NEARBY && (searching || !near_page_ready()); }
void ui_nearby_tick(uint32_t now_ms)
{
	if (ui_frame()->scr != SCR_NEARBY)
		return;
	if (!searching) {
		if (now_ms - refresh_at >= 5000u) {
			position_fix_t fix;
			uint8_t src = position_fix(&fix, now_ms);
			nearby_db_t current;
			bool have = nearby_db(&current);
			if (src != source || have != present || (have && current.generation != db.generation) ||
			    (src && aprs_distance_m(origin.lat, origin.lon, fix.lat, fix.lon) >= 1609u))
				near_start();
			else
				refresh_at = now_ms;
		}
		if (!searching) near_labels_tick();
		return;
	}
	// The fast build processed 128 records per pass. Stop sooner when flash work takes time, so input is serviced
	// between passes; the UI task schedules another pass promptly while a search is active.
	uint32_t started = hal_millis();
	for (unsigned n = 0; n < 128u && cursor < scan_end; n++) {
		if (n != 0 && hal_millis() - started >= 15u)
			break;
		uint16_t index = cursor++;
		if (!scan_count || index < scan_first || index >= scan_first + scan_count) {
			scan_first = index;
			scan_count = (unsigned)(db.count - index) < SCAN_BLOCK ? (unsigned)(db.count - index) : SCAN_BLOCK;
			if (!nearby_scan_block(&db, scan_first, scan_count, filter_mode || filter_band, scan_raw)) {
				// A new database may have been installed during the search.
				near_start();
				return;
			}
		}
		const nearby_scan_t r = scan_raw[index - scan_first];
		if (!r.valid || (filter_mode && (r.mode & NEARBY_MODE_MASK) != filter_mode))
			continue;
		if (!in_bounds(r.lat, r.lon)) continue;
		if ((filter_band == 1 && r.uhf) || (filter_band == 2 && !r.uhf))
			continue;
		uint32_t d = aprs_distance_m(origin.lat, origin.lon, r.lat, r.lon);
		if (d > (uint32_t)ranges[filter_range] * 1609u)
			continue;
		matched++;
		uint16_t boundary = cache_start / (CACHE_RESULTS / RESULTS);
		if (boundary && (d < fences[boundary - 1u].meters || (d == fences[boundary - 1u].meters && index <= fences[boundary - 1u].index))) continue;
		remaining++;
		unsigned i = count;
		while (i && hits[i - 1u].meters > d)
			i--;
		if (i == CACHE_RESULTS)
			continue;
		if (count < CACHE_RESULTS)
			count++;
		for (unsigned j = count - 1u; j > i; j--)
			hits[j] = hits[j - 1u];
		hits[i].meters = d;
		hits[i].index = index;
	}
	if (cursor >= scan_end) {
		searching = false;
		refresh_at = now_ms;
		ui_dirty();
	}
}
static void distance(sbuf_t *b, uint32_t m)
{
	uint32_t tenths = (m * 10u + 804u) / 1609u;
	sb_u32(b, tenths / 10u, 0);
	sb_chr(b, '.');
	sb_u32(b, tenths % 10u, 1);
	sb_str(b, " mi");
}
static const char *mode_name(uint8_t m)
{
	switch (m & NEARBY_MODE_MASK) {
	case NEARBY_FM: return "FM";
	case NEARBY_DMR: return "DMR";
	case NEARBY_P25: return "P25";
	case NEARBY_NXDN: return "NXDN";
	case NEARBY_YSF: return "YSF";
	default: return "?";
	}
}
static uint16_t page_offset(void) { return (uint16_t)((page - cache_start) * RESULTS); }
static uint16_t page_count(void) {
	uint16_t offset = page_offset();
	return count > offset ? ((unsigned)(count - offset) > RESULTS ? RESULTS : (unsigned)(count - offset)) : 0;
}
static bool near_page_ready(void)
{
	uint16_t start = page_offset(), end = (uint16_t)(start + page_count());
	for (uint16_t i = start; i < end; i++)
		if (!labels[i].state) return false;
	return true;
}
static bool has_next(void) { return remaining > page_offset() + page_count(); }
static uint16_t near_count(void) { return searching || !near_page_ready() ? 0 : (uint16_t)(page_count() + 1u + (page != 0) + has_next()); }
static const char *near_body(void)
{
	static char b[44];
	if (!present)
		return TR(NEARBY_NO_DB, "Install a repeater database");
	if (!source)
		return TR(NEARBY_NO_FIX, "Waiting for position");
	if (searching)
		return TR(NEARBY_SEARCHING, "Finding repeaters...");
	if (!near_page_ready())
		return TR(NEARBY_LOADING_PAGE, "Loading page...");
	sbuf_t s;
	sb_init(&s, b, sizeof b);
	sb_str(&s, source == POSITION_SRC_FIXED ? TR(NEARBY_FIXED, "Fixed") : source == POSITION_SRC_GPS ? "GPS" : TR(NEARBY_HOST, "Host"));
	sb_str(&s, "  ");
	sb_u32(&s, matched, 0);
	sb_str(&s, "  ");
	sb_u32(&s, page + 1u, 0);
	sb_chr(&s, '/');
	sb_u32(&s, matched ? (matched + RESULTS - 1u) / RESULTS : 1, 0);
	return b;
}
// Load the current page first, then the other cached pages. Publish a page once its labels are ready.
static void near_labels_tick(void)
{
	bool ready = near_page_ready();
	uint16_t start = page_offset(), end = (uint16_t)(start + page_count()), i = start;
	while (i < end && labels[i].state) i++;
	if (i == end) {
		i = 0;
		while (i < count && labels[i].state) i++;
		if (i == count) return;
	}
	uint32_t name_offset;
	uint8_t mode;
	near_label_t *label = &labels[i];
	if (nearby_label_fields(&db, hits[i].index, &name_offset, &mode) &&
	    nearby_text(&db, name_offset, label->name, sizeof label->name)) {
		label->mode = mode;
		label->state = 1;
	} else {
		label->state = 2;
	}
	if (!ready && near_page_ready()) ui_dirty();
}
static void near_item(uint16_t i, ui_item_t *it)
{
	uint16_t shown = page_count();
	if (i >= shown) {
		if (has_next() && i == shown) str_copy(it->label, sizeof it->label, TR(NEARBY_NEXT, "Next page"));
		else if (page && i == shown + has_next()) str_copy(it->label, sizeof it->label, TR(NEARBY_PREVIOUS, "Previous page"));
		else str_copy(it->label, sizeof it->label, TR(NEARBY_OPTIONS, "Options"));
		return;
	}
	const near_label_t *label = &labels[page_offset() + i];
	if (label->state == 1) str_copy(it->label, sizeof it->label, label->name);
	else str_copy(it->label, sizeof it->label, "?");
	sbuf_t b;
	sb_init(&b, it->value, sizeof it->value);
	if (label->state == 1) { sb_str(&b, mode_name(label->mode)); sb_chr(&b, ' '); }
	distance(&b, hits[page_offset() + i].meters);
}

static void parse_groups(void)
{
	group_count = 0; note_start = chosen.notes_offset;
	char text[100];
	if ((chosen.mode & NEARBY_MODE_MASK) != NEARBY_DMR || !note_start ||
	    !nearby_text(&db, note_start, text, sizeof text) || text[0] != '@') return;
	uint32_t off = note_start + 1u;
	for (;;) {
		if (!nearby_text(&db, off, text, sizeof text)) { note_start = 0; return; }
		char *end = strpbrk(text, ";|");
		if (!end) { note_start = 0; return; }
		if (end > text && group_count < sizeof group_offsets / sizeof group_offsets[0]) group_offsets[group_count++] = off;
		off += (uint32_t)(end-text)+1u;
		if (*end == '|') { note_start = off; return; }
		if (off >= db.bytes) { note_start = 0; return; }
	}
}
static bool group_at(uint16_t i, uint8_t *slot, uint32_t *tg, char *label, size_t cap)
{
	char text[100];
	if (i >= group_count || !nearby_text(&db, group_offsets[i], text, sizeof text) || (text[0] != '1' && text[0] != '2') || text[1] != ':') return false;
	*slot = (uint8_t)(text[0]-'0'); *tg = 0;
	const char *p = text+2;
	while (*p >= '0' && *p <= '9') { if (*tg > 1677721u) return false; *tg = *tg*10u+(uint32_t)(*p++-'0'); }
	if (!*tg || *tg >= 0xffffffu) return false;
	if (cap) {
		size_t n = 0;
		if (*p == '=') { p++; while (*p && *p != ';' && *p != '|' && n+1 < cap) label[n++] = *p++; }
		label[n] = 0;
	}
	return true;
}
static void near_select(uint16_t i, bool hold)
{
	(void)hold;
	uint16_t shown = page_count();
	if (i >= shown) {
		if (has_next() && i == shown) {
			if (page_offset() + shown < count) {
				page++;
				ui_frame()->focus = ui_frame()->top = 0;
				ui_dirty();
			} else {
				fences[page / (CACHE_RESULTS / RESULTS)] = hits[count - 1u];
				cache_start = ++page;
				begin_page();
			}
		} else if (page && i == shown + has_next()) {
			page--;
			if (page < cache_start) {
				cache_start = (page / (CACHE_RESULTS / RESULTS)) * (CACHE_RESULTS / RESULTS);
				begin_page();
			} else {
				ui_frame()->focus = ui_frame()->top = 0;
				ui_dirty();
			}
		} else ui_push(SCR_NEARBY_OPTIONS, 0);
		return;
	}
	selected = hits[page_offset() + i].index;
	if (!nearby_read(&db, selected, &chosen)) return;
	if (!nearby_text(&db, chosen.name_offset, chosen_name, sizeof chosen_name)) chosen_name[0] = 0;
	chosen_access = 255;
	nearby_access(&db, selected, &chosen_access);
	parse_groups();
	ui_push(SCR_NEARBY_DETAIL, 0);
}

static void near_context(uint16_t i) { (void)i; ui_push(SCR_NEARBY_OPTIONS, 0); }
const ui_scr_def_t ui_nearby_screen = {
	.name = "nearby", .flags = SF_LIST | SF_FIELD, .prefix = TRN(NEARBY_TITLE, "Nearby repeaters"),
	.empty = TRN(NEARBY_WAIT, "Searching"), .body = near_body, .count = near_count, .item = near_item,
	.select = near_select, .context = near_context, .enter = near_start,
};
static uint16_t detail_count(void) {
	uint8_t mode = chosen.mode & NEARBY_MODE_MASK;
	return mode == NEARBY_NXDN ? 10 : (mode == NEARBY_DMR || mode == NEARBY_P25) ? 9 : 8;
}
static const char *detail_title(void) { return chosen_name; }
static const char *access_label(void)
{
	if (chosen_access == 2) return "Restricted";
	if (chosen_access == 1) return chosen.mode & NEARBY_RESTRICTED ? "Open; check" : "Open";
	if (chosen_access == 0) return chosen.mode & NEARBY_RESTRICTED ? "Unknown; check" : "Unknown";
	return chosen.mode & NEARBY_RESTRICTED ? TR(NEARBY_RESTRICTED_TEXT, "Restricted") : TR(NEARBY_UNVERIFIED, "Check listing");
}

static void detail_item(uint16_t i, ui_item_t *it)
{
	nearby_record_t r = chosen;
	uint8_t mode = r.mode & NEARBY_MODE_MASK;
	bool dmr = mode == NEARBY_DMR, fm = mode == NEARBY_FM, group = dmr || mode == NEARBY_P25 || mode == NEARBY_NXDN;
	sbuf_t b;
	sb_init(&b, it->value, sizeof it->value);
	switch (i) {
	case 0: str_copy(it->label, sizeof it->label, "RX"); sb_freq(&b, r.rx_hz); break;
	case 1: str_copy(it->label, sizeof it->label, "TX"); sb_freq(&b, r.tx_hz); break;
	case 2: case 3: {
		bool tx = i == 2;
		if (dmr) {
			str_copy(it->label, sizeof it->label, tx ? "Color code" : "Timeslot");
			if (tx ? r.cc <= 15 : r.slot == 1 || r.slot == 2) sb_u32(&b, tx ? r.cc : r.slot, 0); else sb_chr(&b, '?');
			break;
		}
		str_copy(it->label, sizeof it->label, fm ? (tx ? "TX tone" : "RX tone") :
			mode == NEARBY_P25 ? (tx ? "TX NAC" : "RX NAC") : mode == NEARBY_NXDN ? (tx ? "TX RAN" : "RX RAN") : (tx ? "TX DG-ID" : "RX DG-ID"));
		uint16_t w = tx ? r.tx_tone : r.rx_tone;
		if (w == NEARBY_UNKNOWN_TONE) sb_chr(&b, '?');
		else if (!fm) { if (mode == NEARBY_P25) sb_hex(&b,w,3); else sb_u32(&b,w,0); }
		else if (!w) sb_str(&b, TR(NEARBY_NO_TONE, "None"));
		else { subtone_t t = {0}; t.type = w & 0x8000u ? (w & 0x4000u ? TONE_DCS_INV : TONE_DCS) : TONE_CTCSS; t.value = w & 0x8000u ? w & 511u : w; sb_tone(&b, &t); }
		break;
	}
	case 4:
		str_copy(it->label, sizeof it->label, group ? "Talkgroup" : TR(NEARBY_ACCESS, "Access"));
		if (group) { if (r.tg) sb_u32(&b,r.tg,0); else if (dmr && group_count) sb_str(&b,"Select"); else sb_chr(&b,'?'); }
		else sb_str(&b, access_label());
		break;
	case 5: str_copy(it->label, sizeof it->label, TR(NEARBY_ACTIVE, "Make active")); break;
	case 6: str_copy(it->label, sizeof it->label, TR(NEARBY_SAVE, "Save to channel")); break;
	case 7: str_copy(it->label, sizeof it->label, TR(NEARBY_MORE, "More information")); break;
	case 8: str_copy(it->label, sizeof it->label, TR(NEARBY_ACCESS, "Access")); sb_str(&b, access_label()); break;
	case 9: str_copy(it->label, sizeof it->label, "NXDN rate"); if (r.slot) sb_str(&b,r.slot==1?"4800":"9600"); else sb_chr(&b,'?'); break;
	}
}
static void tg_kept(void)
{
	uint32_t n = 0;
	for (const char *p = tg_text; *p; p++) {
		if (*p < '0' || *p > '9') { ui_toast("Invalid talkgroup"); return; }
		n = n * 10u + (uint32_t)(*p - '0');
	}
	uint8_t mode = chosen.mode & NEARBY_MODE_MASK;
	if (!n || n >= 0xffffffu || (mode == NEARBY_P25 && n > 65535u) || (mode == NEARBY_NXDN && n > 65519u)) { ui_toast("Invalid talkgroup"); return; }
	chosen.tg = n;
	ui_dirty();
}
static bool selected_channel(channel_t *ch, uint32_t *tg)
{
	nearby_record_t r = chosen;
	char name[17];
	if (!nearby_text(&db, r.name_offset, name, sizeof name) ||
	    !nearby_to_channel(&r, ch, name)) {
		ui_toast(TR(NEARBY_INCOMPLETE, "Settings incomplete or restricted"));
		return false;
	}
	*tg = r.tg;
	return true;
}
static uint16_t step_tone(uint16_t wire, bool hold)
{
	if (wire == NEARBY_UNKNOWN_TONE) return 0;
	subtone_t t = {0};
	t.type = wire & 0x8000u ? (wire & 0x4000u ? TONE_DCS_INV : TONE_DCS) : wire ? TONE_CTCSS : TONE_NONE;
	t.value = wire & 0x8000u ? wire & 511u : wire;
	t = tones_step(&t, hold ? -1 : 1);
	return t.type == TONE_NONE ? 0 : t.type == TONE_CTCSS ? t.value : (uint16_t)(0x8000u | (t.type == TONE_DCS_INV ? 0x4000u : 0u) | t.value);
}
static void manual_tg(void)
{
	sbuf_t b; sb_init(&b,tg_text,sizeof tg_text);
	if (chosen.tg) sb_u32(&b,chosen.tg,0);
	ui_menus_nearby_digits(tg_text,8,tg_kept);
}
static uint16_t groups_count(void) { return group_count+1u; }
static void groups_item(uint16_t i, ui_item_t *it)
{
	if (i == group_count) { str_copy(it->label,sizeof it->label,"Manual talkgroup"); return; }
	uint8_t slot; uint32_t tg;
	if (!group_at(i,&slot,&tg,it->label,sizeof it->label)) return;
	sbuf_t b; sb_init(&b,it->value,sizeof it->value); sb_str(&b,"TS"); sb_u32(&b,slot,0); sb_chr(&b,' '); sb_u32(&b,tg,0);
	if (!it->label[0]) str_copy(it->label,sizeof it->label,"Talkgroup");
}
static void groups_select(uint16_t i,bool hold)
{
	(void)hold;
	if (i == group_count) { ui_pop(); manual_tg(); return; }
	uint8_t slot; uint32_t tg; char label[1];
	if (group_at(i,&slot,&tg,label,sizeof label)) { chosen.slot=slot; chosen.tg=tg; ui_pop(); ui_dirty(); }
}
const ui_scr_def_t ui_nearby_groups_screen = {
	.name="nearby-groups", .flags=SF_LIST, .prefix=TRN(NEARBY_GROUPS,"Select talkgroup"), .count=groups_count, .item=groups_item, .select=groups_select,
};
static void code_kept(void)
{
	uint8_t mode=chosen.mode&NEARBY_MODE_MASK, radix=mode==NEARBY_P25?16:10;
	uint32_t n=0;
	if (!tg_text[0]) return;
	for(const char *p=tg_text;*p;p++){
		int d=*p>='0'&&*p<='9'?*p-'0':*p>='A'&&*p<='F'?*p-'A'+10:*p>='a'&&*p<='f'?*p-'a'+10:-1;
		if(d<0||d>=radix){ui_toast("Invalid access code");return;}
		n=n*radix+(uint32_t)d;
	}
	if(n>(mode==NEARBY_P25?4095u:mode==NEARBY_NXDN?63u:99u)){ui_toast("Invalid access code");return;}
	if(code_row==2) { chosen.tx_tone=(uint16_t)n; if(chosen.rx_tone==NEARBY_UNKNOWN_TONE)chosen.rx_tone=(uint16_t)n; }
	else chosen.rx_tone=(uint16_t)n;
	ui_dirty();
}
static void detail_select(uint16_t i, bool hold)
{
	channel_t ch; uint32_t tg;
	uint8_t mode=chosen.mode&NEARBY_MODE_MASK;
	if (mode == NEARBY_DMR) {
		if (i == 2) { chosen.cc = chosen.cc > 15 ? 0 : (chosen.cc + 1u) % 16u; ui_dirty(); return; }
		if (i == 3) { chosen.slot = chosen.slot == 1 ? 2 : 1; ui_dirty(); return; }
		if (i == 4) { if(group_count)ui_push(SCR_NEARBY_GROUPS,0);else manual_tg();return; }
	} else if (mode == NEARBY_FM) {
		if (i == 2) { chosen.tx_tone = step_tone(chosen.tx_tone, hold); ui_dirty(); return; }
		if (i == 3) { chosen.rx_tone = step_tone(chosen.rx_tone, hold); ui_dirty(); return; }
	} else {
		if(i==2 || i==3) {
			code_row=(uint8_t)i; uint16_t value=i==2?chosen.tx_tone:chosen.rx_tone;
			sbuf_t b;sb_init(&b,tg_text,sizeof tg_text);
			if(value!=NEARBY_UNKNOWN_TONE){if(mode==NEARBY_P25)sb_hex(&b,value,3);else sb_u32(&b,value,0);}
			if(mode==NEARBY_P25)ui_menus_text(tg_text,3,code_kept);else ui_menus_nearby_digits(tg_text,2,code_kept);
			return;
		}
		if(i==4 && mode!=NEARBY_YSF){manual_tg();return;}
		if(i==9 && mode==NEARBY_NXDN){chosen.slot=chosen.slot==1?2:1;ui_dirty();return;}
	}
	if (i == 7) ui_push(SCR_NEARBY_NOTES, 0);
	if (i == 5 && selected_channel(&ch, &tg)) {
		if (radio_req_nearby(&ch, tg)) ui_go_home();
		else ui_toast(TR(NEARBY_BUSY, "Radio busy"));
	}
	if (i == 6 && selected_channel(&ch, &tg))
		ui_push(SCR_NEARBY_ZONE, 0);
}
const ui_scr_def_t ui_nearby_detail_screen = {
	.name = "nearby-detail", .flags = SF_LIST, .title = detail_title, .count = detail_count, .item = detail_item, .select = detail_select, .hint = TRN(NEARBY_EDIT_HINT, "OK: change setting"),
};
static uint8_t saved_mode, saved_band, saved_range;
static void options_enter(void) {
	saved_mode = filter_mode;
	saved_band = filter_band;
	saved_range = filter_range;
}
static uint16_t options_count(void) { return 5; }
static void options_item(uint16_t i, ui_item_t *it)
{
	sbuf_t b;
	sb_init(&b, it->value, sizeof it->value);
	switch (i) {
	case 0: str_copy(it->label, sizeof it->label, TR(NEARBY_MODE, "Mode")); sb_str(&b, filter_mode == 0 ? TR(NEARBY_ALL, "All") : mode_name(filter_mode)); break;
	case 1: str_copy(it->label, sizeof it->label, TR(NEARBY_BAND, "Band")); sb_str(&b, filter_band == 0 ? TR(NEARBY_ALL, "All") : filter_band == 1 ? "VHF" : "UHF"); break;
	case 2: str_copy(it->label, sizeof it->label, TR(NEARBY_RANGE, "Range")); sb_u32(&b, ranges[filter_range], 0); sb_str(&b, " mi"); break;
	case 3: str_copy(it->label, sizeof it->label, ui_frame()->arg == 1 ? TR(NEARBY_SEARCH, "Search repeaters") : TR(NEARBY_REFRESH, "Refresh list")); break;
	case 4: {
		nearby_db_t current; char date[11];
		str_copy(it->label, sizeof it->label, TR(NEARBY_DB_DATE, "Database date"));
		if (nearby_db(&current) && nearby_date(&current, date)) sb_str(&b, date);
		else sb_str(&b, TR(NEARBY_DATE_UNKNOWN, "Unknown"));
		it->flags |= UI_ITEM_INFO;
		break;
	}
	}
}
static void options_select(uint16_t i, bool hold)
{
	(void)hold;
	if (i == 0) {
		switch(filter_mode) {
		case 0: filter_mode=NEARBY_FM;break;
		case NEARBY_FM:filter_mode=NEARBY_DMR;break;
		case NEARBY_DMR:filter_mode=NEARBY_P25;break;
		case NEARBY_P25:filter_mode=NEARBY_NXDN;break;
		case NEARBY_NXDN:filter_mode=NEARBY_YSF;break;
		default:filter_mode=0;break;
		}
	}
	if (i == 1) filter_band = (filter_band + 1u) % 3u;
	if (i == 2) filter_range = (filter_range + 1u) % (sizeof ranges / sizeof ranges[0]);
	if (i == 4) return;
	if (i == 3) {
		bool initial = ui_frame()->arg == 1;
		ui_pop();
		if (initial) ui_push(SCR_NEARBY, 0);
		else near_start();
	}
	else ui_dirty();
}
static bool options_key(const input_event_t *ev)
{
	if (ev->action == ACT_BACK && ev->gesture == GESTURE_PRESS) {
		filter_mode = saved_mode; filter_band = saved_band; filter_range = saved_range;
		ui_pop();
		return true;
	}
	return false;
}
const ui_scr_def_t ui_nearby_options_screen = {
	.name = "nearby-options", .flags = SF_LIST, .prefix = TRN(NEARBY_OPTIONS, "Options"),
	.enter = options_enter, .count = options_count, .item = options_item, .select = options_select, .key = options_key,
};
static uint16_t zone_count(void) { return codeplug_zone_count(); }
static void zone_item(uint16_t i, ui_item_t *it) { codeplug_zone_name(i, it->label); }
static void zone_select(uint16_t i, bool hold)
{
	(void)hold;
	channel_t ch;
	uint32_t tg;
	if (selected_channel(&ch, &tg)) {
		if (ui_svc_nearby_save(&ch, tg, i)) { ui_pop(); ui_toast(TR(NEARBY_SAVING, "Saving repeater...")); }
		else ui_toast(TR(NEARBY_SAVE_BUSY, "Cannot save now"));
	}
}
const ui_scr_def_t ui_nearby_zone_screen = {
	.name = "nearby-zone", .flags = SF_LIST, .prefix = TRN(NEARBY_CHOOSE_ZONE, "Choose zone"),
	.count = zone_count, .item = zone_item, .select = zone_select,
};
// Page long notes from flash rather than reserving RAM for the largest listing.
#define NOTE_CHUNK 1024u
static char notes[NOTE_CHUNK + 40u];
static uint16_t notes_first, notes_max;
static uint32_t notes_page;
static bool notes_more, notes_end;
static const char *notes_body(void)
{
    nearby_record_t r;
    notes_more = false;
    if (!nearby_read(&db, selected, &r) || !note_start || note_start >= db.bytes ||
        notes_page > (db.bytes - note_start) / NOTE_CHUNK ||
        !nearby_text(&db, note_start + notes_page * NOTE_CHUNK, notes, NOTE_CHUNK + 2u) || !notes[0])
        return TR(NEARBY_NO_NOTES, "No additional information");
    notes_more = strlen(notes) > NOTE_CHUNK;
    if (notes_more) {
        notes[NOTE_CHUNK] = 0;
        str_copy(notes + NOTE_CHUNK, sizeof notes - NOTE_CHUNK, "\n[Down for next page]");
    }
    return notes;
}
static void notes_enter(void) { notes_first = 0; notes_page = 0; notes_end = false; }
static void notes_draw(void)
{
    const char *body = notes_body();
    if (notes_end) { notes_first = UINT16_MAX; notes_end = false; }
    notes_max = (uint16_t)ui_draw_text_page(ui_view(), &ui_st, detail_title(), body, &notes_first, false);
}
static bool notes_key(const input_event_t *ev)
{
    int dir = ev->action == ACT_NAV_UP ? -1 : ev->action == ACT_NAV_DOWN ? 1 : ev->action == ACT_ENC_STEP ? (ev->value > 0 ? 1 : -1) : 0;
    if (!dir || (ev->gesture != GESTURE_PRESS && ev->gesture != GESTURE_REPEAT && ev->gesture != GESTURE_LONG && ev->action != ACT_ENC_STEP)) return false;
    if (dir > 0 && notes_first >= notes_max && notes_more) { notes_page++; notes_first = 0; }
    else if (dir < 0 && notes_first == 0 && notes_page) { notes_page--; notes_end = true; }
    else {
        int next = (int)notes_first + dir;
        notes_first = (uint16_t)(next < 0 ? 0 : next > notes_max ? notes_max : next);
    }
    ui_dirty();
    return true;
}
const ui_scr_def_t ui_nearby_notes_screen = {
	.name = "nearby-notes", .flags = SF_FIELD | SF_NO_STRIP, .enter = notes_enter, .draw = notes_draw, .key = notes_key,
};
#endif
