// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
#ifndef NEARBY_TOKENS_H
#define NEARBY_TOKENS_H
#include <stdint.h>
#include <stdbool.h>
// The lookup callback reads an exact dictionary word from outside the working
// buffer. It must not write beyond capacity and must report its actual length.
typedef bool (*nearby_token_lookup_t)(void *ctx,uint32_t index,uint8_t *out,uint32_t capacity,uint32_t *written);
bool nearby_tokens_expand(uint8_t *buffer,uint32_t output_length,uint32_t encoded_length,nearby_token_lookup_t lookup,void *ctx);
#endif
