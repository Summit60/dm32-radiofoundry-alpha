// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Copyright (c) 2026 Summit Radio Designs
#ifndef RFOUNDRY_NEARBY_H
#define RFOUNDRY_NEARBY_H
#include <stdint.h>
#include <stdbool.h>
#include "codeplug/codeplug.h"

#define NEARBY_RECORD_BYTES 27u
#define NEARBY_LEGACY_BYTES 36u
#define NEARBY_BANK_BYTES 0x7F000u
#define NEARBY_DATA_OFFSET 4096u
#define NEARBY_MAX_RECORDS ((NEARBY_BANK_BYTES - NEARBY_DATA_OFFSET) / NEARBY_RECORD_BYTES)
#define NEARBY_FM 1u
#define NEARBY_DMR 2u
#define NEARBY_RESTRICTED 4u
#define NEARBY_P25 8u
#define NEARBY_NXDN 9u
#define NEARBY_YSF 10u
#define NEARBY_MODE_MASK 11u
#define NEARBY_UNKNOWN_TONE 0xffffu

typedef struct {
	int32_t lat, lon;
	uint32_t rx_hz, tx_hz, tg;
	uint16_t tx_tone, rx_tone;
	uint8_t mode, cc, slot, bw;
	uint32_t name_offset, notes_offset;
} nearby_record_t;

typedef struct {
	int32_t lat, lon;
	uint8_t mode, uhf;
	bool valid;
} nearby_scan_t;

typedef struct {
	uint32_t bank, generation, bytes;
	uint16_t count;
} nearby_db_t;

bool nearby_db(nearby_db_t *db);
bool nearby_read_block(const nearby_db_t *db, uint16_t first, uint16_t count, uint8_t *raw, uint8_t *stride);
// Read only the fields needed to search. flags is required when a mode or band filter is active.
bool nearby_scan_block(const nearby_db_t *db, uint16_t first, uint16_t count, bool flags, nearby_scan_t *out);
bool nearby_label_fields(const nearby_db_t *db, uint16_t index, uint32_t *name_offset, uint8_t *mode);
bool nearby_decode_record(const uint8_t *raw, uint8_t stride, nearby_record_t *r);
bool nearby_read(const nearby_db_t *db, uint16_t index, nearby_record_t *r);
bool nearby_date(const nearby_db_t *db, char out[11]);
bool nearby_text(const nearby_db_t *db, uint32_t offset, char *out, uint16_t cap);
bool nearby_to_channel(const nearby_record_t *r, channel_t *ch, const char *name);
bool nearby_access(const nearby_db_t *db, uint16_t index, uint8_t *access);
bool nearby_begin_compact(uint16_t count, uint32_t bytes, uint32_t crc);
bool nearby_begin(uint16_t count, uint32_t bytes, uint32_t crc);
bool nearby_chunk(uint32_t offset, const uint8_t *data, uint16_t len);
bool nearby_commit(void);
void nearby_abort(void);
#endif
