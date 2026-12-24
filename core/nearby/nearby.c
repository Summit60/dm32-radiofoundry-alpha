// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Copyright (c) 2026 Summit Radio Designs
#include "nearby/nearby.h"
#include "nearby/nearby_compact.h"
#include "storage/storage.h"
#include "radio/tones.h"
#include "hal_time.h"
#include <string.h>

#define LEGACY_MAGIC 0x324e5253u /* SRN2 */
#define MAGIC 0x334e5253u /* SRN3 */
#define COMPACT_MAGIC 0x344e5253u /* SRN4 */
#define COMMIT 0x524e564fu
typedef struct {
	uint32_t magic, generation, count, bytes, crc, header_crc, commit;
} header_t;
_Static_assert(sizeof(nearby_record_t) == NEARBY_LEGACY_BYTES, "nearby record layout");
static struct {
	uint32_t bank, offset, crc;
	header_t h;
	bool active;
} upload;

static nearby_compact_t compact;
static uint32_t compact_bank = UINT32_MAX, compact_generation, compact_crc;
static bool compact_flash(void *ctx, uint32_t offset, void *out, uint32_t len)
{
	return board.flash->read((uint32_t)(uintptr_t)ctx + offset, out, len);
}
static bool open_compact(uint32_t bank, const header_t *h)
{
	if (compact_bank == bank && compact_generation == h->generation && compact_crc == h->crc)
		return true;
	compact_bank = UINT32_MAX;
	if (!nearby_compact_open(&compact, compact_flash, (void *)(uintptr_t)(bank + NEARBY_DATA_OFFSET),
	                         h->bytes, (uint16_t)h->count)) return false;
	compact_bank = bank; compact_generation = h->generation; compact_crc = h->crc;
	return true;
}
static bool region(uint32_t *base)
{
	const hal_flash_map_t *m = storage_map();
	if (!storage_ready() || m == NULL || m->nearby_size != 2u * NEARBY_BANK_BYTES ||
	    m->nearby_addr % STORAGE_SECTOR || board.flash->erase_size != STORAGE_SECTOR ||
	    m->nearby_addr > board.flash->size || m->nearby_size > board.flash->size - m->nearby_addr)
		return false;
	*base = m->nearby_addr;
	return true;
}

static uint32_t record_bytes(const header_t *h) { return h->magic == LEGACY_MAGIC ? NEARBY_LEGACY_BYTES : NEARBY_RECORD_BYTES; }
static bool valid_header(uint32_t bank, header_t *h)
{
	return board.flash->read(bank, h, sizeof *h) && (h->magic == MAGIC || h->magic == LEGACY_MAGIC || h->magic == COMPACT_MAGIC) &&
		h->commit == COMMIT && h->count <= NEARBY_MAX_RECORDS && (h->magic == COMPACT_MAGIC ? h->count && h->bytes >= 76u : h->bytes >= h->count * record_bytes(h)) &&
		h->bytes <= NEARBY_BANK_BYTES - NEARBY_DATA_OFFSET &&
		h->header_crc == storage_crc32(0, h, 20);
}

static bool choose(uint32_t base, nearby_db_t *db)
{
	header_t a, b;
	bool x = valid_header(base, &a), y = valid_header(base + NEARBY_BANK_BYTES, &b);
	if (!x && !y)
		return false;
	bool second = y && (!x || (int32_t)(b.generation - a.generation) > 0);
	for (unsigned attempt = 0; attempt < 2; attempt++, second = !second) {
		if (!(second ? y : x)) continue;
		const header_t *h = second ? &b : &a;
		uint32_t bank = base + (second ? NEARBY_BANK_BYTES : 0u);
		if (h->magic == COMPACT_MAGIC && !open_compact(bank, h)) continue;
		*db = (nearby_db_t){bank, h->generation, h->magic == COMPACT_MAGIC ? compact.raw_bytes : h->bytes, (uint16_t)h->count};
		return true;
	}
	return false;
}

bool nearby_db(nearby_db_t *db)
{
	uint32_t base;
	storage_lock();
	bool ok = region(&base) && choose(base, db);
	storage_unlock();
	return ok;
}

static uint32_t u24(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16; }
static int32_t s24(const uint8_t *p) { uint32_t n = u24(p); return (int32_t)(n & 0x800000u ? n | 0xff000000u : n); }
static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static bool decode_record(const uint8_t *p, bool legacy, nearby_record_t *r)
{
	bool ok = true;
	if (legacy) {
		memcpy(r, p, sizeof *r);
	} else {
		int32_t lat = s24(p), lon = s24(p+3);
		if (lat < -900000 || lat > 900000 || lon < -1800000 || lon > 1800000) ok = false;
		else {
			r->lat = lat*1000; r->lon = lon*1000;
			r->rx_hz = (p[19]&32 ? 400000000u : 136000000u) + 5u*u24(p+6);
			r->tx_hz = (p[19]&64 ? 400000000u : 136000000u) + 5u*u24(p+9);
			r->tg = u24(p+12); r->tx_tone = u16(p+15); r->rx_tone = u16(p+17);
			r->mode = p[19]&15u; r->bw = p[19]&16 ? 25 : 12;
			r->cc = (p[20]&31u) == 31 ? 255 : p[20]&31u;
			r->slot = (p[20]>>5)&3u; r->name_offset = u24(p+21); r->notes_offset = u24(p+24);
		}
	}
	if (!ok) return false;
	uint8_t mode = r->mode & NEARBY_MODE_MASK;
	return r->lat >= -900000000 && r->lat <= 900000000 && r->lon >= -1800000000 && r->lon <= 1800000000 &&
		r->rx_hz != 0 && (mode == NEARBY_FM || mode == NEARBY_DMR || mode == NEARBY_P25 || mode == NEARBY_NXDN || mode == NEARBY_YSF);
}

// Read a contiguous block under one flash lock and validate the bank once.
// Callers must discard the block if its generation no longer matches.
bool nearby_read_block(const nearby_db_t *db, uint16_t first, uint16_t count,
                       uint8_t *raw, uint8_t *stride)
{
	uint32_t base;
	header_t h;
	storage_lock();
	bool ok = region(&base) && (db->bank == base || db->bank == base + NEARBY_BANK_BYTES) &&
		valid_header(db->bank, &h) && h.generation == db->generation &&
		first < h.count && count && count <= h.count - first;
	if (ok) {
		*stride = (uint8_t)record_bytes(&h);
		if (h.magic == COMPACT_MAGIC)
			ok = open_compact(db->bank, &h) && nearby_compact_records(&compact, first, count, raw);
		else ok = board.flash->read(db->bank + NEARBY_DATA_OFFSET + (uint32_t)first * *stride,
			raw, (uint32_t)count * *stride);
	}
	storage_unlock();
	return ok;
}

bool nearby_scan_block(const nearby_db_t *db, uint16_t first, uint16_t count, bool flags, nearby_scan_t *out)
{
	uint32_t base;
	header_t h;
	storage_lock();
	bool ok = out && count && count <= NEARBY_COMPACT_BATCH && region(&base) &&
		(db->bank == base || db->bank == base + NEARBY_BANK_BYTES) && valid_header(db->bank, &h) &&
		h.generation == db->generation && first < h.count && count <= h.count - first;
	if (ok && h.magic == COMPACT_MAGIC) {
		ok = open_compact(db->bank, &h) && nearby_compact_scan(&compact, first, count, flags, out);
	} else if (ok) {
		uint8_t raw[8u * NEARBY_LEGACY_BYTES];
		uint8_t stride = (uint8_t)record_bytes(&h);
		for (uint16_t at = 0; ok && at < count;) {
			uint16_t remaining = (uint16_t)(count - at);
			uint16_t n = remaining > 8u ? 8u : remaining;
			ok = board.flash->read(db->bank + NEARBY_DATA_OFFSET + (uint32_t)(first + at) * stride,
				raw, (uint32_t)n * stride);
			for (uint16_t j = 0; ok && j < n; j++) {
				nearby_record_t r;
				bool valid = decode_record(raw + (uint32_t)j * stride, h.magic == LEGACY_MAGIC, &r);
				out[at+j] = (nearby_scan_t){.lat = valid ? r.lat : 0, .lon = valid ? r.lon : 0,
					.mode = valid ? (r.mode & NEARBY_MODE_MASK) : 0, .uhf = valid && r.rx_hz >= 300000000u, .valid = valid};
			}
			at = (uint16_t)(at + n);
		}
	}
	storage_unlock();
	return ok;
}

bool nearby_decode_record(const uint8_t *raw, uint8_t stride, nearby_record_t *r)
{
	if (stride != NEARBY_LEGACY_BYTES && stride != NEARBY_RECORD_BYTES) return false;
	return decode_record(raw, stride == NEARBY_LEGACY_BYTES, r);
}

bool nearby_label_fields(const nearby_db_t *db, uint16_t index, uint32_t *name_offset, uint8_t *mode)
{
	uint32_t base;
	header_t h;
	storage_lock();
	bool ok = name_offset && mode && region(&base) && (db->bank == base || db->bank == base + NEARBY_BANK_BYTES) &&
		valid_header(db->bank, &h) && h.generation == db->generation && index < h.count;
	if (ok && h.magic == COMPACT_MAGIC) {
		ok = open_compact(db->bank, &h) && nearby_compact_label(&compact, index, name_offset, mode);
	} else if (ok) {
		uint8_t raw[NEARBY_LEGACY_BYTES];
		uint8_t stride = (uint8_t)record_bytes(&h);
		nearby_record_t r;
		ok = board.flash->read(db->bank + NEARBY_DATA_OFFSET + (uint32_t)index * stride, raw, stride) &&
			decode_record(raw, h.magic == LEGACY_MAGIC, &r);
		if (ok) { *name_offset = r.name_offset; *mode = r.mode; }
	}
	storage_unlock();
	return ok;
}

bool nearby_read(const nearby_db_t *db, uint16_t index, nearby_record_t *r)
{
	uint8_t raw[NEARBY_LEGACY_BYTES], stride;
	return nearby_read_block(db, index, 1, raw, &stride) && nearby_decode_record(raw, stride, r);
}

// Snapshot date trailer for compact and legacy databases.
bool nearby_date(const nearby_db_t *db, char out[11])
{
 uint32_t base; header_t h; uint8_t tail[12]; out[0] = 0;
 storage_lock();
 bool ok = region(&base) && (db->bank == base || db->bank == base + NEARBY_BANK_BYTES) &&
  valid_header(db->bank, &h) && h.generation == db->generation;
 if (ok && h.magic == COMPACT_MAGIC) ok = open_compact(db->bank, &h);
 uint32_t bytes = ok && h.magic == COMPACT_MAGIC ? compact.raw_bytes : ok ? h.bytes : 0;
 if (ok && bytes >= sizeof tail)
  ok = h.magic == COMPACT_MAGIC ? nearby_compact_text(&compact, bytes - sizeof tail, tail, sizeof tail) :
   board.flash->read(db->bank + NEARBY_DATA_OFFSET + bytes - sizeof tail, tail, sizeof tail);
 else ok = false;
 storage_unlock();
 if (!ok || memcmp(tail, "NRD1", 4)) return false;
 for (unsigned i=4;i<12;i++) if (tail[i]<'0'||tail[i]>'9') return false;
 memcpy(out,tail+4,4);out[4]='-';memcpy(out+5,tail+8,2);out[7]='-';memcpy(out+8,tail+10,2);out[10]=0;
 return true;
}

bool nearby_text(const nearby_db_t *db, uint32_t offset, char *out, uint16_t cap)
{
	if (!cap)
		return false;
	out[0] = 0;
	if (!offset)
		return true;
	uint32_t base;
	header_t h;
	storage_lock();
	bool ok = region(&base) && (db->bank == base || db->bank == base + NEARBY_BANK_BYTES) &&
		valid_header(db->bank, &h) && h.generation == db->generation &&
		offset >= h.count * record_bytes(&h);
	if (ok && h.magic == COMPACT_MAGIC) ok = open_compact(db->bank, &h);
	uint32_t bytes = ok && h.magic == COMPACT_MAGIC ? compact.raw_bytes : ok ? h.bytes : 0;
	ok = ok && offset < bytes;
	if (ok) {
		uint32_t n = bytes - offset;
		if (n >= cap)
			n = cap - 1u;
		ok = h.magic == COMPACT_MAGIC ? nearby_compact_text(&compact, offset, out, n) : board.flash->read(db->bank + NEARBY_DATA_OFFSET + offset, out, n);
		out[ok ? n : 0] = 0;
	}
	storage_unlock();
	return ok;
}

bool nearby_access(const nearby_db_t *db, uint16_t index, uint8_t *access)
{
	uint32_t base; header_t h;
	storage_lock();
	bool ok = region(&base) && (db->bank == base || db->bank == base + NEARBY_BANK_BYTES) &&
		valid_header(db->bank, &h) && h.generation == db->generation && h.magic == COMPACT_MAGIC &&
		open_compact(db->bank, &h) && nearby_compact_access(&compact, index, access);
	storage_unlock();
	return ok;
}
static bool tone(uint16_t w, subtone_t *t)
{
	if (w == NEARBY_UNKNOWN_TONE)
		return false;
	if (w & 0x8000u) {
		if (w & 0x3e00u)
			return false;
		t->type = w & 0x4000u ? TONE_DCS_INV : TONE_DCS;
		t->value = w & 511u;
	} else {
		if (w && (w < 300u || w > 3000u))
			return false;
		t->type = w ? TONE_CTCSS : TONE_NONE;
		t->value = w;
	}
	return tones_valid(t);
}

bool nearby_to_channel(const nearby_record_t *r, channel_t *ch, const char *name)
{
	memset(ch, 0, sizeof *ch);
	if ((r->mode & NEARBY_RESTRICTED) || !board_in_band(r->rx_hz, false) || !board_in_band(r->tx_hz, true))
		return false;
	for (unsigned i = 0; i < CODEPLUG_NAME_LEN && name[i]; i++)
		ch->name[i] = name[i];
	ch->rx_hz = r->rx_hz;
	ch->tx_hz = r->tx_hz;
	ch->power = CODEPLUG_POWER_DEFAULT;
	ch->bw = r->bw == 25 ? RADIO_BW_25K : RADIO_BW_12K5;
	if ((r->mode & NEARBY_MODE_MASK) == NEARBY_FM) {
		ch->mode = RADIO_MODE_FM;
		return tone(r->tx_tone, &ch->tx_tone) && tone(r->rx_tone, &ch->rx_tone);
	}
	if ((r->mode & NEARBY_MODE_MASK) == NEARBY_DMR && r->cc <= 15 && (r->slot == 1 || r->slot == 2) &&
	    r->tg > 0 && r->tg < 0xffffffu) {
		ch->mode = RADIO_MODE_DMR;
		ch->color_code = r->cc;
		ch->timeslot = r->slot;
		return true;
	}
	// A transient channel carries non-FM access codes in the otherwise unused tone
	// value fields. The VFO and tagged-channel save paths interpret them explicitly.
#if CONFIG_P25
	if ((r->mode & NEARBY_MODE_MASK) == NEARBY_P25 && r->tx_tone <= 0xfff && r->rx_tone <= 0xfff && r->tg && r->tg <= 65535) {
		ch->mode = RADIO_MODE_P25; ch->tx_tone.value = r->tx_tone; ch->rx_tone.value = r->rx_tone; return true;
	}
#endif
#if CONFIG_NXDN
	if ((r->mode & NEARBY_MODE_MASK) == NEARBY_NXDN && r->tx_tone <= 63 && r->rx_tone <= 63 &&
	    (r->slot == 1 || r->slot == 2) && r->tg && r->tg <= 65519) {
		ch->mode = RADIO_MODE_NXDN; ch->tx_tone.value = r->tx_tone; ch->rx_tone.value = r->rx_tone; ch->timeslot = r->slot; return true;
	}
#endif
#if CONFIG_YSF
	if ((r->mode & NEARBY_MODE_MASK) == NEARBY_YSF && r->tx_tone <= 99 && r->rx_tone <= 99) {
		ch->mode = RADIO_MODE_YSF; ch->tx_tone.value = r->tx_tone; ch->rx_tone.value = r->rx_tone; return true;
	}
#endif
	return false;
}

// First-use protection: a bank that is not ours must be entirely erased.
static bool writable(uint32_t bank)
{
	header_t h;
	if (!board.flash->read(bank, &h, sizeof h))
		return false;
	if ((h.magic == MAGIC || h.magic == LEGACY_MAGIC || h.magic == COMPACT_MAGIC) && h.header_crc == storage_crc32(0, &h, 20))
		return true;
	uint8_t buf[128];
	for (uint32_t off = 0; off < NEARBY_BANK_BYTES; off += sizeof buf) {
		if (!board.flash->read(bank + off, buf, sizeof buf))
			return false;
		for (unsigned i = 0; i < sizeof buf; i++)
			if (buf[i] != 0xffu)
				return false;
		if ((off & (STORAGE_SECTOR - 1u)) == STORAGE_SECTOR - sizeof buf) hal_delay_ms(1);
	}
	return true;
}

static bool begin(uint16_t count, uint32_t bytes, uint32_t crc, bool packed)
{
	uint32_t base;
	storage_lock();
	upload.active = false;
	bool ok = region(&base) && count <= NEARBY_MAX_RECORDS && (packed ? count && bytes >= 76u : bytes >= count * NEARBY_RECORD_BYTES) && bytes <= NEARBY_BANK_BYTES - NEARBY_DATA_OFFSET;
	if (ok) {
		nearby_db_t current;
		bool exists = choose(base, &current);
		uint32_t bank = exists && current.bank == base ? base + NEARBY_BANK_BYTES : base;
		if (compact_bank == bank) compact_bank = UINT32_MAX;
		header_t h = { packed ? COMPACT_MAGIC : MAGIC, exists ? current.generation + 1u : 1u, count, bytes, crc, 0, 0xffffffffu };
		h.header_crc = storage_crc32(0, &h, 20);
		// On initial installation prove both banks are unused or already ours. A committed
		// header then certifies ownership of the entire reserved region, so an interrupted
		// erase of the other header can safely be retried.
		ok = (exists || (writable(base) && writable(base + NEARBY_BANK_BYTES))) &&
			board.flash->erase(bank) && board.flash->write(bank, &h, sizeof h);
		if (ok) {
			upload.bank = bank;
			upload.h = h;
			upload.offset = upload.crc = 0;
			upload.active = true;
		}
	}
	storage_unlock();
	return ok;
}

bool nearby_begin(uint16_t count, uint32_t bytes, uint32_t crc) { return begin(count, bytes, crc, false); }
bool nearby_begin_compact(uint16_t count, uint32_t bytes, uint32_t crc) { return begin(count, bytes, crc, true); }
bool nearby_chunk(uint32_t offset, const uint8_t *data, uint16_t len)
{
	storage_lock();
	bool ok = upload.active && offset == upload.offset && len != 0 &&
		offset <= upload.h.bytes && len <= upload.h.bytes - offset &&
		len <= STORAGE_SECTOR - (offset % STORAGE_SECTOR);
	if (ok) {
		uint32_t address = upload.bank + NEARBY_DATA_OFFSET + offset;
		ok = (offset % STORAGE_SECTOR != 0 || board.flash->erase(address)) &&
			board.flash->write(address, data, len);
		if (ok) {
			uint8_t check[128];
			for (uint16_t i = 0; i < len && ok;) {
				uint16_t n = (size_t)(len - i) < sizeof check ? (uint16_t)(len - i) : sizeof check;
				ok = board.flash->read(address + i, check, n) && memcmp(check, data + i, n) == 0;
				i += n;
			}
		}
		if (ok) {
			upload.offset += len;
			upload.crc = storage_crc32(upload.crc, data, len);
		}
	}
	if (!ok)
		upload.active = false;
	storage_unlock();
	return ok;
}

bool nearby_commit(void)
{
	storage_lock();
	uint32_t mark = COMMIT;
	bool ok = upload.active && upload.offset == upload.h.bytes &&
		upload.crc == upload.h.crc;
	if (ok && upload.h.magic == COMPACT_MAGIC) {
		compact_bank = UINT32_MAX;
		ok = open_compact(upload.bank, &upload.h);
	}
	if (ok) ok = board.flash->write(upload.bank + offsetof(header_t, commit), &mark, sizeof mark);
	upload.active = false;
	storage_unlock();
	return ok;
}
void nearby_abort(void)
{
	storage_lock();
	upload.active = false;
	storage_unlock();
}
