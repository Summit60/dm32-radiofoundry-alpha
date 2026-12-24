// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Copyright (c) 2026 Summit Radio Designs
#include "config.h"
#if CONFIG_NEARBY
#include "debuglink/debuglink.h"
#include "debuglink/dl_frame.h"
#include "nearby/nearby.h"

static uint32_t get32(const uint8_t *p)
{
	return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
static void put32(uint8_t *p, uint32_t v)
{
	for (unsigned i = 0; i < 4; i++)
		p[i] = (uint8_t)(v >> (8u * i));
}

size_t debuglink_cmd_nearby(const uint8_t *req, uint16_t len, uint8_t *out, size_t cap)
{
	out[0] = DL_ST_BAD_ARG;
	if (!len)
		return 1;
	if (((req[0] >= 1 && req[0] <= 3) || req[0] == 5) && debuglink_transmitting()) {
		out[0] = DL_ST_BUSY;
		return 1;
	}
	bool ok = false;
	switch (req[0]) {
	case 0: { // capabilities and inventory
		if (len != 1 || cap < 14)
			break;
		nearby_db_t db = {0};
		nearby_db(&db);
		out[0] = DL_ST_OK;
		out[1] = 4;
		put32(out + 2, NEARBY_BANK_BYTES - NEARBY_DATA_OFFSET);
		put32(out + 6, db.count);
		put32(out + 10, db.generation);
		return 14;
	}
	case 1:
		if (len == 11)
			ok = nearby_begin((uint16_t)(req[1] | req[2] << 8), get32(req + 3), get32(req + 7));
		break;
	case 5:
		if (len == 11)
			ok = nearby_begin_compact((uint16_t)(req[1] | req[2] << 8), get32(req + 3), get32(req + 7));
		break;
	case 2:
		if (len > 5)
			ok = nearby_chunk(get32(req + 1), req + 5, (uint16_t)(len - 5));
		break;
	case 3:
		if (len == 1)
			ok = nearby_commit();
		break;
	case 4:
		if (len == 1) {
			nearby_abort();
			ok = true;
		}
		break;
	default:
		break;
	}
	out[0] = ok ? DL_ST_OK : DL_ST_REFUSED;
	return 1;
}
#endif
