// SPDX-License-Identifier: MIT
// First-occurrence, receive-only P25 trunk call timing. Zero means not observed.
#ifndef P25_VOICE_TIMELINE_H
#define P25_VOICE_TIMELINE_H
#include <stdint.h>
#include "config.h"
enum p25_timing_event {
    P25_TIME_GRANT, P25_TIME_TUNE_START, P25_TIME_TUNED, P25_TIME_PROVIDER,
    P25_TIME_SAMPLE, P25_TIME_SYNC, P25_TIME_NID, P25_TIME_LDU,
    P25_TIME_VALID_FRAME, P25_TIME_METADATA, P25_TIME_SUBMIT, P25_TIME_QUEUE,
    P25_TIME_PCM, P25_TIME_SPEAKER, P25_TIME_GAP, P25_TIME_END, P25_TIME_COUNT
};
#if CONFIG_DIAG && defined(__csky__) && CONFIG_P25_TRUNK && CONFIG_AIR_RX_ADAPT
#define P25_TIMELINE 1
typedef struct {
    uint32_t seq, hz, tg, source;
    uint32_t ms[P25_TIME_COUNT];
    uint8_t slot, protected_grant, late, duid, frame, metadata, reason, reserved;
} p25_timeline_record_t;
extern volatile p25_timeline_record_t p25_timeline_records[2];
extern volatile uint32_t p25_timeline_active;
void p25_timeline_begin(uint32_t hz, uint32_t tg, uint32_t source, uint8_t slot, uint8_t enc);
void p25_timeline_mark(enum p25_timing_event event);
void p25_timeline_end(uint8_t reason);
void p25_timeline_metadata(uint8_t late, uint8_t status);
void p25_timeline_frame(uint8_t duid, uint8_t frame);
uint32_t p25_timeline_audio_queue(uint8_t phase2);
void p25_timeline_audio_mark(uint32_t seq, enum p25_timing_event event);
#else
#define P25_TIMELINE 0
static inline void p25_timeline_mark(enum p25_timing_event event) { (void)event; }
static inline void p25_timeline_end(uint8_t reason) { (void)reason; }
static inline void p25_timeline_metadata(uint8_t late, uint8_t status) { (void)late; (void)status; }
static inline void p25_timeline_frame(uint8_t duid, uint8_t frame) { (void)duid; (void)frame; }
static inline uint32_t p25_timeline_audio_queue(uint8_t phase2) { (void)phase2; return 0; }
static inline void p25_timeline_audio_mark(uint32_t seq, enum p25_timing_event event) { (void)seq; (void)event; }
#endif
#endif
