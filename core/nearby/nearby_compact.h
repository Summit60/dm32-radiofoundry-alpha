// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
#ifndef NEARBY_COMPACT_H
#define NEARBY_COMPACT_H
#include <stdint.h>
#include <stdbool.h>
#include "nearby/nearby.h"
#define NEARBY_COMPACT_CACHE 8192u
#define NEARBY_COMPACT_BATCH 32u
#define NEARBY_COMPACT_WORDS 893u
// The caller holds the storage lock across each operation. Read offsets are relative to the compact file.
typedef bool (*nearby_compact_io_t)(void *, uint32_t, void *, uint32_t);
typedef struct {
 nearby_compact_io_t read; void *context;
 uint32_t bytes,raw_bytes,count,crc,bs,nb,nt,nwords,words_at,struct_at,text_at,struct_len,tail_len;
 uint32_t nfreq,noff,ntone,ntx,ntg,group,descs,coords,access,records,txex,tgex;
 uint32_t loaded,scope;
 uint32_t scan_group, scan_flags_group;
 uint8_t scan_desc[12];
 uint8_t scan_flags[512];
 uint16_t word_offsets[NEARBY_COMPACT_WORDS];
 uint8_t cache[NEARBY_COMPACT_CACHE];
} nearby_compact_t;
bool nearby_compact_open(nearby_compact_t *, nearby_compact_io_t, void *, uint32_t bytes, uint16_t expected_count);
bool nearby_compact_records(nearby_compact_t *, uint16_t first, uint16_t count, uint8_t *out);
bool nearby_compact_scan(nearby_compact_t *, uint16_t first, uint16_t count, bool flags, nearby_scan_t *out);
bool nearby_compact_label(nearby_compact_t *, uint16_t index, uint32_t *name_offset, uint8_t *mode);
bool nearby_compact_text(nearby_compact_t *, uint32_t offset, void *out, uint32_t len);
bool nearby_compact_access(nearby_compact_t *, uint16_t index, uint8_t *access);
#endif
