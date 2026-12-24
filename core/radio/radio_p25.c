// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// P25 conventional on a channel, the radio core's side (radio_p25.h)
#include "config.h"
#if CONFIG_P25	// the whole file
#include <stddef.h>
#include <string.h>
#include "board.h"
#include "radio/voice_gain.h"
#include "radio/radio_p25.h"
#include "p25/p25_codeplug.h"
#include "p25/p25_timeline.h"
#include "codeplug/codeplug_modes.h"
#include "radio/radio_bands.h"
#if CONFIG_IMBE
#include "imbe/imbeVoice.h"
// the call layer packs what a frame's codes corrected as the decoder reads it
_Static_assert(P25_VOICE_ERRS(11, 2, 1) == IMBE_ERRS(11, 2, 1) && P25_VOICE_ERRS(15, 3, 1) != IMBE_ERRS_LOST &&
	       P25_IMBE_BYTES == IMBE_BYTES, "the voice frame or its error byte differ");
_Static_assert(P25_VOICE_FRAMES <= IMBE_VOICE_PRIME_MAX, "one LDU primes the voice path");
#endif
#if CONFIG_NXDN && !defined(HAL_VOCODER_LEND_BYTES)
#include "nxdn/nxdn_engine.h"
#endif
#if CONFIG_YSF && !defined(HAL_VOCODER_LEND_BYTES)
#include "ysf/ysf_engine.h"
#endif
#if CONFIG_P25_TRUNK
#include "hal_time.h"
#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
#include "air/air_softmodem.h"
volatile uint8_t radio_p25_rate_requested;
#if P25_TIMELINE
volatile p25_timeline_record_t p25_timeline_records[2];
volatile uint32_t p25_timeline_active;
static uint32_t timeline_seq;

void p25_timeline_begin(uint32_t hz, uint32_t tg, uint32_t source, uint8_t slot, uint8_t enc)
{
    p25_timeline_end(255u);
    uint32_t seq = ++timeline_seq;
    if (!seq) seq = ++timeline_seq;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    r->seq = 0;
    for (unsigned i = 0; i < P25_TIME_COUNT; i++) r->ms[i] = 0;
    r->hz = hz; r->tg = tg; r->source = source; r->slot = slot; r->protected_grant = enc;
    r->late = r->duid = r->frame = r->metadata = r->reason = 0;
    r->ms[P25_TIME_GRANT] = hal_millis();
    r->seq = seq;
    p25_timeline_active = seq;
}

void p25_timeline_mark(enum p25_timing_event event)
{
    uint32_t seq = p25_timeline_active;
    if (!seq) return;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    // Do not attribute old provider or audio activity before the new receiver is ready.
    if (event == P25_TIME_PROVIDER && !r->ms[P25_TIME_TUNED]) return;
    if (event >= P25_TIME_SAMPLE && event < P25_TIME_END && !r->ms[P25_TIME_PROVIDER]) return;
    if ((event == P25_TIME_PCM || event == P25_TIME_SPEAKER) && !r->ms[P25_TIME_QUEUE]) return;
    if (!r->ms[event]) r->ms[event] = hal_millis();
}

void p25_timeline_metadata(uint8_t late, uint8_t status)
{
    uint32_t seq = p25_timeline_active;
    if (!seq) return;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    if (!r->ms[P25_TIME_PROVIDER]) return;
    r->late |= late;
    r->metadata = status;
    if (status == 1u) p25_timeline_mark(P25_TIME_METADATA);
}

void p25_timeline_frame(uint8_t duid, uint8_t frame)
{
    uint32_t seq = p25_timeline_active;
    if (!seq) return;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    if (!r->ms[P25_TIME_PROVIDER] || r->ms[P25_TIME_VALID_FRAME]) return;
    r->duid = duid;
    r->frame = frame;
    p25_timeline_mark(P25_TIME_VALID_FRAME);
}

// The audio callback may drain speech after the follower has already returned to control.
uint32_t p25_timeline_audio_queue(uint8_t phase2)
{
    uint32_t seq = p25_timeline_active;
    if (!seq) return 0;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    if ((r->slot != 255u) != (phase2 != 0) || !r->ms[P25_TIME_SUBMIT]) return 0;
    p25_timeline_mark(P25_TIME_QUEUE);
    return seq;
}

void p25_timeline_audio_mark(uint32_t seq, enum p25_timing_event event)
{
    if (!seq) return;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    if (r->seq == seq && r->ms[P25_TIME_QUEUE] && !r->ms[event]) r->ms[event] = hal_millis();
}

void p25_timeline_end(uint8_t reason)
{
    uint32_t seq = p25_timeline_active;
    if (!seq) return;
    volatile p25_timeline_record_t *r = &p25_timeline_records[seq & 1u];
    r->reason = reason;
    p25_timeline_mark(P25_TIME_END);
    p25_timeline_active = 0;
}
#endif
static volatile uint32_t dsp_until;
static volatile uint16_t dsp_mode_req;
static volatile uint16_t dsp_voice_req;
static volatile uint32_t dsp_profile_req;
static volatile bool dsp_pair_req;
static volatile uint8_t gain_mode_req, voice_atten_req = 255;
static uint16_t gain_original[3];
static bool gain_original_valid;
static volatile uint32_t trace_until;
static volatile uint8_t retention_req, atten_req, term_req;
// UI writes the field preference only. The radio task owns the RF hardware.
static int8_t field_attenuation_db = 6;

int8_t radio_p25_field_attenuation(void)
{
    return __atomic_load_n(&field_attenuation_db, __ATOMIC_RELAXED);
}

void radio_p25_step_field_attenuation(int direction)
{
    int db = radio_p25_field_attenuation();
    if (direction > 0)
        db = db < 0 ? 0 : db >= 21 ? -1 : db + 3;
    else if (direction < 0)
        db = db < 0 ? 21 : db == 0 ? -1 : db - 3;
    __atomic_store_n(&field_attenuation_db, (int8_t)db, __ATOMIC_RELAXED);
}
static uint8_t atten_last = 255;
static radio_p25_diag_t diag;
static uint16_t rf_original[3];
static uint16_t rf_applied = 0xFFFFu;
static bool rf_original_valid;
static struct {
	uint32_t hz, since, blocks;
	uint8_t step, best, best_rate, previous_state;
	bool holding;
} gain;
static uint32_t history[RADIO_P25_HISTORY_DEPTH], history_ms, history_tune;
static volatile uint8_t history_seq;
uint32_t radio_p25_history(uint32_t out[RADIO_P25_HISTORY_DEPTH])
{
	uint8_t seq;
	uint32_t ms;
	do {
		seq = history_seq;
		__atomic_signal_fence(__ATOMIC_SEQ_CST);
		memcpy(out, history, sizeof history);
		ms = history_ms;
		__atomic_signal_fence(__ATOMIC_SEQ_CST);
	} while ((seq & 1u) || seq != history_seq);
	return ms;
}
static void remember_caller(uint32_t caller)
{
	bool same_call = history_tune == diag.tune_seq && history[0] != 0;
	// A grant without a source can be upgraded when its link control arrives.
	if (same_call && (history[0] == caller || (caller & RADIO_P25_HISTORY_TG)))
		return;
	history_seq++;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	if (!same_call && history[0] != caller) {
        unsigned last = history[1] == caller ? 1u : RADIO_P25_HISTORY_DEPTH - 1u;
        for (unsigned i = last; i > 0; --i)
            history[i] = history[i - 1u];
	}
	history[0] = caller;
	history_tune = diag.tune_seq;
	history_ms = hal_millis();
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	history_seq++;
}

void radio_p25_diag(radio_p25_diag_t *out) { *out = diag; }

#endif
#include "p25/p25_follow.h"
static int8_t trunk_soft[P25_UNIT_SYMS_MAX];

// Phase 2 voice channels (docs/spec/p25-phase2.md 7.2). A vocoder that lends P25 its memory decodes their voice in
// the first HAL_VOCODER_DECODE_BYTES of it, so what runs then sits above (p25_mem_t)
#if CONFIG_P25_PHASE2 && defined(HAL_VOCODER_LEND_BYTES) && !defined(HAL_VOCODER_DECODE_BYTES)
#error "a lending vocoder says how much of its memory a decode uses (HAL_VOCODER_DECODE_BYTES)"
#endif
#if CONFIG_P25_PHASE2
#define P25_P2_RX	1
#include "p25/p25p2_rx.h"
#include "radio/voice_play.h"

// The receiver on the slot followed, in the voice path's memory (the Phase 1 engine and voice path are stopped). Its
// hooks run in the provider's task and leave the follower's news for the radio task
typedef struct {
	air_session_t session;
	p25p2_rx_t rx;
	uint8_t frame[(P25P2_BURST_SYMS + 3) / 4];
	volatile uint32_t src, dst;
	volatile uint8_t ends;		// calls the channel ended (END_PTT, IDLE, HANGTIME)
	volatile uint8_t why;		// p25p2_why_t
	volatile bool active, enc, unit;
	bool tried, begun;		// voice_play_begin was called, and took the call (provider's task)
	bool known;			// the call says whether it is encrypted: no voice plays before
	uint16_t voice_seen;		// the radio task's
	uint8_t ends_seen;
	bool enc_seen;
	// The Phase 1 engine's set-up, for its start after: its memory is this receiver's and the vocoder's meanwhile
	p25_engine_cfg_t cfg;
	p25_engine_hooks_t hooks;
} p25_p2_t;
#endif

// A trunked channel's follower (docs/spec/p25-trunking.md 7) and what it runs on. The provider's task hands it units
// and calls, the radio task ticks it and carries out its retunes; the two never run it at once (enter_* below)
typedef struct {
	p25_follow_t f;
	p25_follow_cfg_t cfg;
	uint16_t groups[P25_CP_GROUP_MAX];
	p25_follow_cc_t cc[P25_CP_CTL_MAX];
	p25_follow_iden_t iden[P25_FOLLOW_IDENS];
	// The last retune the follower asked (its tune hook, from either task): want moves past done until the radio
	// task has carried it out
	volatile uint8_t want, done;
	uint8_t what;
	uint32_t hz, id;
	bool owed;			// the receiver is on the new frequency, the follower not told yet
	volatile uint8_t in_prov, in_radio;	// which task is inside the follower
	// The inbound burst the follower asked last (its send hook, from either task), as want / done above
	volatile uint8_t burst_want, burst_done;
	uint32_t burst_hz;
	uint8_t burst[P25_TSBK_BYTES];
	// PTT and the end of our transmission, for the follower at the radio task's next turn inside it
	bool ptt, talk_end;
	uint8_t ptt_seq, ptt_done;
	uint8_t tdma_seen;		// the follower's TDMA refusal count (low byte) last seen
	uint16_t t_tdma;		// ... when it last moved: hal_millis() in 64 ms steps
#if P25_P2_RX
	uint8_t slot;			// the last retune's slot on a two-slot carrier, 0xFF none
	p25p2_sys_t tune_sys;		// identity at the same grant, published with the requested slot
#endif
} p25_trunk_t;
_Static_assert(P25_CP_IDEN_MAX == P25_FOLLOW_IDENS, "one identifier plan size");
_Static_assert(RADIO_P25_TRUNK_HUNT == P25_FOLLOW_HUNT && RADIO_P25_TRUNK_CONTROL == P25_FOLLOW_CONTROL &&
	       RADIO_P25_TRUNK_VOICE == P25_FOLLOW_VOICE, "the view's trunking states are the follower's");
#endif
#ifndef P25_P2_RX
#define P25_P2_RX	0
#endif

// What runs while P25 is on: the engine and, with the decoder, the voice path's queue and decoder memory. On a
// trunked channel the follower too, and its set-up as the codeplug gives it, read before the voice path starts
// On a Phase 2 voice channel the slot's receiver takes the engine's and the voice path's place (both stopped), above
// what the vocoder's decoder uses of lent memory; the follower stays above it too
typedef struct {
#if CONFIG_P25_TRUNK
	union {
		struct {
			p25_engine_t eng;
			union {
#if CONFIG_IMBE
				imbe_voice_mem_t voice;
#endif
				p25_trunk_cfg_t load;
			};
		};
#if P25_P2_RX
		struct {
#ifdef HAL_VOCODER_LEND_BYTES
			uint8_t p2_decoder[HAL_VOCODER_DECODE_BYTES];	// the vocoder's, while Phase 2 voice plays
#endif
			p25_p2_t p2;
		};
#endif
	};
	p25_trunk_t trunk;
#else
	p25_engine_t eng;
#if CONFIG_IMBE
	imbe_voice_mem_t voice;
#endif
#endif
#if CONFIG_IMBE && RFOUNDRY_NO_PCM
	int16_t pcm[HAL_DMR_PCM_WORDS];	// the DMR modem's PCM stream's block (modem_pcm)
#endif
} p25_mem_t;
#if P25_P2_RX && defined(HAL_VOCODER_LEND_BYTES)
_Static_assert(offsetof(p25_mem_t, trunk) >= HAL_VOCODER_DECODE_BYTES, "the follower is above the vocoder's decoder");
#endif

#ifdef HAL_VOCODER_LEND_BYTES
// The platform's DMR vocoder lends its memory while P25 runs (hal_vocoder_t.lend): no copy here
_Static_assert(sizeof(p25_mem_t) <= HAL_VOCODER_LEND_BYTES, "P25 does not fit the memory the vocoder lends");
#else
// NXDN and YSF run in this memory while P25 is idle (radio_p25_idle_mem): room for their engines too, which can be
// the larger (a build without the voice decoder or trunking)
static union {
	p25_mem_t p25;
#if CONFIG_NXDN
	nxdn_engine_t nxdn;
#endif
#if CONFIG_YSF
	ysf_engine_t ysf;
#endif
} own_mem __attribute__((aligned(8)));
#endif

#if CONFIG_IMBE
#define SILENCE		imbe_silence
#else
// No decoder in the build: the silence frame (pitch code 216) for what the engine sends
static const uint8_t silence_frame[P25_IMBE_BYTES] = { 0xD8 };
#define SILENCE		silence_frame
#endif

static const radio_p25_settings_t defaults = {
	.rx_nac = P25_NAC_DEFAULT, .tx_nac = P25_NAC_DEFAULT, .rx_tgid = 0, .talkaround = RADIO_P25_TA_AUTO,
	.unit_call = false, .tx_dst = 1, .unit_id = 0,
};
static radio_p25_settings_t set;
static p25_mem_t *mem;			// while running

#if CONFIG_IMBE
#define TX_FRAMES	8	// encoded frames held for the engine (160 ms)

// The voice path (imbe/imbeVoice.h) behind the engine's hooks
static void v_start(const p25_call_t *c, void *ctx) { (void)c; (void)ctx; imbeVoiceRxStart(); }
static void v_frame(const uint8_t v[P25_IMBE_BYTES], uint8_t errs, void *ctx) { (void)ctx; imbeVoiceRxFrame(v, errs); }
static void v_end(void *ctx) { (void)ctx; imbeVoiceRxEnd(); }
static bool v_tx(uint8_t v[P25_IMBE_BYTES], void *ctx) { (void)ctx; return imbeVoiceTxNext(v); }
static const p25_engine_hooks_t voice_hooks = { .rx_start = v_start, .rx_voice = v_frame, .rx_end = v_end, .tx_voice = v_tx };
#endif
static radio_p25_stats_t stats;
static p25_call_stats_t call_base;	// the call layer's counters when the engine started (they restart with it)
static air_session_stats_t air_base;
static uint32_t rx_calls_base, tx_calls_base, filler_base;
#if CONFIG_P25_TRUNK
static bool trunk;			// the engine runs a trunked channel
static radio_p25_trunk_view_t tview;	// the radio task's copy, for any task
static uint8_t twhy;			// RADIO_TRUNK_WHY_* of the last PTT refused or request failed
static bool ttx;			// the follower's transmit side is on
#if P25_P2_RX
static bool p2_on;			// the Phase 2 receiver runs (mem->p2)
static p25p2_stats_t p2_total;		// its counters, kept between voice channels
#endif
#endif
#if P25_P2_RX
#define P2_ON	p2_on
#else
#define P2_ON	false
#endif

// The Phase 1 engine: NULL while P25 is off or on a Phase 2 voice channel (its memory is the slot's receiver's then)
static p25_engine_t *engine(void)
{
	p25_mem_t *m = mem;

	return m != NULL && !P2_ON ? &m->eng : NULL;
}

// The engine's set-up in force, kept by the slot's receiver while that runs
static const p25_engine_cfg_t *engine_cfg(const p25_mem_t *m)
{
#if P25_P2_RX
	if (p2_on)
		return &m->p2.cfg;
#endif
	return &m->eng.cfg;
}

#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
static void choose_dsp(bool control_only, uint32_t now)
{
	bool leased = !ttx && (int32_t)(now - dsp_until) < 0;
	uint16_t requested = ttx ? 0 : !leased ? AIR_EXP_CC_VOICE_SPLIT : dsp_mode_req;
	uint16_t active = requested;
	uint32_t profile = leased && dsp_pair_req ? dsp_profile_req : 0xFFu;
	if (leased && dsp_pair_req)
		active = control_only ? requested : dsp_voice_req;
	else if (requested == AIR_EXP_CC_VOICE_SPLIT)
		active = control_only ? AIR_EXP_TEST42_CONTROL : AIR_EXP_TEST42_VOICE;
	else if (requested >= AIR_EXP_SPLIT_WIDE && requested <= AIR_EXP_SPLIT_BASELINE)
		active = control_only ? AIR_EXP_TEST42_CONTROL : requested == AIR_EXP_SPLIT_BASELINE ? AIR_EXP_TEST35_DEFAULT : (uint16_t)(requested - 3u);
	p25_tsbk_hard_only = active == 5;
	air_softmodem_eq_experiment = active;
	air_softmodem_eq_profile = (uint8_t)((profile >> (control_only ? 12 : 15)) & 7u);
	p25_voice_fec_profile = control_only ? 0 : (uint8_t)((profile >> 18) & 3u);
	diag.dsp_request = requested;
	diag.dsp_voice = leased && dsp_pair_req ? dsp_voice_req : 0xFFFFu;
	diag.eq_profile = air_softmodem_eq_profile;
	diag.fec_profile = p25_voice_fec_profile;
	diag.rf_request = (uint16_t)(profile & 0x0FFFu);
}

// Only documented FD6818 receive controls are exposed. Restore the registers
// from the actual device before a retune or lease expiry, including AFC on/off.
static bool rf_reg(uint8_t reg, uint16_t *word, bool write)
{
	uint32_t value = *word;
	if (!board.chip_reg || strcmp(board.name, "DM-32UV") != 0 || !board.chip_reg(0, 0, reg, &value, write))
		return false;
	bool ok = !write || (uint16_t)value == *word;
	*word = (uint16_t)value;
	return ok;
}

static const uint8_t rf_regs[3] = { 0x48, 0x43, 0x73 };

// Freeze the documented RF gain ladder at the currently selected top entry.
static void gain_restore(void)
{
    if (!gain_original_valid)
        return;
    bool restored = true;
    for (unsigned i = 0; i < 3; i++) {
        uint16_t word = gain_original[i];
        if (!rf_reg(0x10u + i, &word, true))
            restored = false;
    }
    gain_original_valid = !restored;
    diag.gain_confirmed = 0;
}

static void gain_apply(bool fixed)
{
    diag.gain_request = fixed;
    if (!fixed) {
        gain_restore();
        diag.gain_confirmed = !gain_original_valid;
        return;
    }
    if (gain_original_valid && diag.gain_confirmed)
        return;
    uint16_t word = 0;
    if (!rf_reg(0x13u, &word, false) || !word || word > 0x3ffu) {
        diag.gain_confirmed = 0;
        return;
    }
    if (!gain_original_valid) {
        for (unsigned i = 0; i < 3; i++)
            if (!rf_reg(0x10u + i, &gain_original[i], false))
                return;
        gain_original_valid = true;
    }
    bool confirmed = true;
    for (unsigned i = 0; i < 3; i++) {
        uint16_t value = word;
        if (!rf_reg(0x10u + i, &value, true))
            confirmed = false;
    }
    if (!confirmed) {
        gain_restore();
        return;
    }
    diag.gain_word = word;
    diag.gain_confirmed = 1;
}

static void rf_restore(void)
{
	if (!ttx)
        gain_restore();
    if (rf_original_valid && !ttx) {
		for (unsigned i = 0; i < 3; i++) {
			uint16_t word = rf_original[i];
			(void)rf_reg(rf_regs[i], &word, true);
		}
	}
	rf_original_valid = false;
	rf_applied = 0xFFFFu;
	diag.rf_confirmed = 0;
}

static void rf_apply(void)
{
	uint16_t request = diag.rf_request;
	if (ttx || request == 0xFFu) {
		if (rf_original_valid)
			rf_restore();
		diag.rf_confirmed = request == 0xFFu;
		return;
	}
	if (rf_applied == request)
		return;
	if (!rf_original_valid) {
		for (unsigned i = 0; i < 3; i++)
			if (!rf_reg(rf_regs[i], &rf_original[i], false))
				return;
		rf_original_valid = true;
	}
	uint16_t words[3] = {rf_original[0], rf_original[1], rf_original[2]};
	uint8_t af = (uint8_t)request, bw = (request >> 8) & 3u, afc = (request >> 10) & 3u;
	if (af != 0xFFu)
		words[0] = (uint16_t)((words[0] & 0xFFF0u) | af);
	if (bw) {
		// Recognized narrow digital setup A and B only. No guessed filter words.
		if (words[1] != 0x4048u && words[1] != 0x3048u && words[1] != 0x4008u) {
			diag.rf_confirmed = 0;
			return;
		}
		if (bw == 2)
			words[1] = 0x3028u;
		else if (words[1] != 0x3048u)
			words[1] = bw == 1 ? 0x4048u : 0x4008u;
	}
	if (afc == 1)
		words[2] &= (uint16_t)~0x0010u;
	else if (afc == 2)
		words[2] |= 0x0010u;
	bool confirmed = true;
	for (unsigned i = 0; i < 3; i++) {
		if (!rf_reg(rf_regs[i], &words[i], true))
			confirmed = false;
	}
	diag.rf_af = words[0];
	diag.rf_bw = words[1];
	diag.rf_afc = words[2];
	diag.rf_confirmed = confirmed;
	if (confirmed)
		rf_applied = request;
}
#endif

static uint32_t conv_hz;		// a conventional channel's frequency
// The last conventional frequency whose link control named a blocked WACN or system ID, until power off: PTT there
// stays refused when the channel is left and taken again, before its next call names the system (0: none). Trunked
// channels need nothing kept: the follower sends nothing until the system identifies itself on each visit
static uint32_t conv_blocked_hz;

static void conv_keep(void)
{
	if (mem->eng.rx.stats.sys_no_tx != 0)
		conv_blocked_hz = conv_hz;
}

// PTT refused: a build without the voice codec (BOARD_NO_PCM: no microphone samples to encode, so an over would
// carry only silence), a receive-only provider (opened without AIR_FIT_TX), or a conventional channel on a blocked
// system
static bool p25_no_tx(void)
{
	if (mem == NULL)
		return false;
	if (!CONFIG_IMBE || P2_ON)
		return true;	// (a Phase 2 voice channel: received only)
	if ((mem->eng.session.fit & AIR_FIT_TX) == 0)
		return true;
	if (radio_p25_trunked())
		return false;
	conv_keep();
	return conv_blocked_hz != 0 && conv_blocked_hz == conv_hz;
}

#if CONFIG_IMBE && RFOUNDRY_NO_PCM
// A board with no PCM path of its own whose DMR modem carries the microphone and the speaker as PCM
// (hal_dmr_modem_t.pcm_start): the voice path's stream, its block in the memory P25 runs in. DMR is stopped while
// P25 runs, so the modem is free
static bool modem_pcm_start(audio_block_cb_t cb, void *ctx)
{
	return mem != NULL && board.dmr->pcm_start(mem->pcm, cb, ctx);
}

static void modem_pcm_stop(void)
{
	board.dmr->pcm_stop();
}

static const hal_audio_t modem_pcm = { .start = modem_pcm_start, .stop = modem_pcm_stop, .slow_start = true };
static bool modem_pcm_used;
#endif

// A transmission on the modem stream's microphone, from before key-up to after release (hal_dmr_modem_t.pcm_tx)
static void modem_pcm_tx(bool on)
{
#if CONFIG_IMBE && RFOUNDRY_NO_PCM
	if (modem_pcm_used && board.dmr->pcm_tx != NULL)
		board.dmr->pcm_tx(on);
#else
	(void)on;
#endif
}

bool radio_p25_speaker_path(uint8_t p2)
{
#if P25_P2_RX
	if (RADIO_P25_P2_FOLLOW(p2))
		return voice_play_modem();
#endif
	(void)p2;
	return radio_p25_modem_pcm();
}

bool radio_p25_modem_pcm(void)
{
#if CONFIG_IMBE && RFOUNDRY_NO_PCM
	return modem_pcm_used;
#else
	return false;
#endif
}

void radio_p25_init(const hal_audio_t *audio)
{
	set = defaults;
	mem = NULL;
	conv_blocked_hz = 0;
#if CONFIG_IMBE && RFOUNDRY_NO_PCM
	modem_pcm_used = audio == NULL && board.dmr != NULL && board.dmr->pcm_start != NULL && board.dmr->pcm_stop != NULL;
	if (modem_pcm_used)
		audio = &modem_pcm;
#endif
#if CONFIG_IMBE
	imbeVoiceInit(audio);
	imbeVoiceSetSpkGainQ8(radio_voice_gain_q8());
#else
	(void)audio;
#endif
}

void radio_p25_settings(radio_p25_settings_t *out)
{
	*out = set;
}

void radio_p25_set_settings(const radio_p25_settings_t *s)
{
	set = *s;
	set.rx_nac &= 0xFFFu;
	set.tx_nac &= 0xFFFu;
	set.unit_id &= 0xFFFFFFu;
	set.tx_dst &= set.unit_call ? 0xFFFFFFu : 0xFFFFu;
	if (set.talkaround > RADIO_P25_TA_OFF)
		set.talkaround = RADIO_P25_TA_AUTO;
}

// What PTT calls: talk group or unit dst
static void talk_lc(p25_lc_t *lc, bool unit, uint32_t dst)
{
	lc->lcf = unit ? P25_LCF_UNIT : P25_LCF_GROUP;
	if (unit)
		lc->dst = dst & 0xFFFFFFu;
	else
		lc->tgid = (uint16_t)dst;
}

void radio_p25_params(const channel_t *ch, uint16_t number, uint32_t own_id, p25_engine_cfg_t *cfg)
{
	p25_conv_cfg_t cc;

	memset(cfg, 0, sizeof(*cfg));
	cfg->silence = SILENCE;
	if (number != 0 && p25_conv_load(number, ch, &cc)) {
		// A stored P25 channel (docs/spec/p25-codeplug.md 2). Selective: its talk group, everyone and unit calls to
		// us; a channel that calls a unit or everyone keeps only the last two
		cfg->rx_nac = cc.conv.rx_nac;
		cfg->tx_nac = cc.conv.tx_nac;
		if (cc.conv.squelch == P25_SQUELCH_SELECTIVE)
			cfg->rx_tgid = cc.target_unit ? (uint16_t)P25_TGID_EVERYONE : (uint16_t)cc.target;
		cfg->unit_id = (set.unit_id != 0 ? set.unit_id : cc.unit_id) & 0xFFFFFFu;
		talk_lc(&cfg->tx_lc, cc.target_unit, cc.target);
		cfg->talkaround = cc.talkaround;
		return;
	}
	cfg->rx_nac = set.rx_nac;
	cfg->tx_nac = set.tx_nac;
	cfg->rx_tgid = set.rx_tgid;
	cfg->unit_id = (set.unit_id != 0 ? set.unit_id : p25_radio_unit_id(own_id)) & 0xFFFFFFu;
	talk_lc(&cfg->tx_lc, set.unit_call, set.tx_dst);
	cfg->talkaround = set.talkaround == RADIO_P25_TA_ON ||
			  (set.talkaround == RADIO_P25_TA_AUTO && (ch->tx_hz == ch->rx_hz || ch->tx_hz == 0));
}

// The engine's configuration as settings: what the screen, the view and the debug link show
static void cfg_settings(const p25_engine_cfg_t *c, radio_p25_settings_t *out)
{
	out->rx_nac = c->rx_nac;
	out->tx_nac = c->tx_nac;
	out->rx_tgid = c->rx_tgid;
	out->talkaround = c->talkaround ? RADIO_P25_TA_ON : RADIO_P25_TA_OFF;
	out->unit_call = c->tx_lc.lcf == P25_LCF_UNIT;
	out->tx_dst = out->unit_call ? c->tx_lc.dst : c->tx_lc.tgid;
	out->unit_id = c->unit_id;
}

bool radio_p25_in_force(radio_p25_settings_t *out)
{
	p25_mem_t *m = mem;

	if (m == NULL)
		return false;
	cfg_settings(engine_cfg(m), out);
	return true;
}

bool radio_p25_fits(void)
{
	return board.air != NULL && (p25_engine_fit(board.air) & AIR_FIT_RX) != 0;
}

bool radio_p25_take(channel_t *ch)
{
	bool kind = ch->kind == CODEPLUG_KIND_P25;
#if CONFIG_P25_TRUNK
	kind = kind || ch->kind == CODEPLUG_KIND_P25_TRUNK;
#endif
	if (!kind || !radio_p25_fits() || radio_listen_band(ch->rx_hz))
		return false;
	ch->mode = RADIO_MODE_P25;
	ch->bw = RADIO_BW_12K5;
	return true;
}

static p25_mem_t *mem_get(void)
{
#ifdef HAL_VOCODER_LEND_BYTES
	size_t len = 0;
	void *m = board.vocoder != NULL && board.vocoder->lend != NULL ? board.vocoder->lend(&len) : NULL;
	if (m == NULL || len < sizeof(p25_mem_t) || ((uintptr_t)m & 7u) != 0) {
		return NULL;
	}
	stats.mem_lent++;
	return m;
#else
	return &own_mem.p25;
#endif
}

#if CONFIG_P25_TRUNK
// One task at a time inside the follower, without a lock: each says it is in, then looks for the other. The task that
// finds the other in leaves again: the provider's drops that unit (the follower takes the next), the radio task's tick
// waits for its next. On one core, whichever runs second sees the other's flag
static bool enter(volatile uint8_t *mine, const volatile uint8_t *other)
{
	*mine = 1;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	if (*other) {
		*mine = 0;
		return false;
	}
	return true;
}

static void leave(volatile uint8_t *mine)
{
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	*mine = 0;
}

// Engine hooks (provider's task): every unit and every call's fields to the follower
static void trunk_unit(const p25_rx_unit_t *u, void *ctx)
{
	p25_mem_t *m = mem;

	(void)ctx;
	if (m == NULL || !enter(&m->trunk.in_prov, &m->trunk.in_radio)) {
		stats.trunk_skips++;
		return;
	}
	p25_follow_unit(&m->trunk.f, u, hal_millis());
	leave(&m->trunk.in_prov);
}

static void trunk_call(const p25_call_t *c, void *ctx)
{
	p25_mem_t *m = mem;

	(void)ctx;
	if (m == NULL || !enter(&m->trunk.in_prov, &m->trunk.in_radio)) {
		stats.trunk_skips++;
		return;
	}
	p25_follow_call(&m->trunk.f, c, hal_millis());
	leave(&m->trunk.in_prov);
}

// The follower's tune hook (inside it, from either task): the request for the radio task, the frequency first
static void trunk_tune(uint32_t hz, uint8_t what, uint32_t id, void *ctx)
{
	p25_trunk_t *t = ctx;

#if P25_TIMELINE
    if (!ttx && radio_p25_rate_requested == 2u &&
        (what == P25_FOLLOW_TUNE_GROUP || what == P25_FOLLOW_TUNE_UNIT))
        p25_timeline_begin(hz, id, t->f.view.src, t->f.view.slot, t->f.view.enc);
    else
        p25_timeline_end(254u);
#endif
	t->hz = hz;
	t->what = what;
	t->id = id;
#if P25_P2_RX
	t->slot = t->f.view.slot;	// set before the hook (p25_follow.h)
	t->tune_sys = (p25p2_sys_t){ t->f.view.wacn, t->f.view.sysid, t->f.view.nac };
#endif
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	t->want++;
}

// The follower's send hook (inside it, from either task): the burst for the radio task, the block first. A burst not
// yet sent is replaced (the follower sends one block at a time)
static bool trunk_send(uint32_t hz, const uint8_t blk[P25_TSBK_BYTES], void *ctx)
{
	p25_trunk_t *t = ctx;

	memcpy(t->burst, blk, P25_TSBK_BYTES);
	t->burst_hz = hz;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	t->burst_want++;
	return true;
}

static const p25_follow_hooks_t follow_hooks = { trunk_tune, NULL, trunk_send };	// no fallback yet (p25-trunking.md 7)

// The follower's configuration from the codeplug's (p25-trunking.md 6), and the engine's: the system's NAC, our unit
// ID, trunking signaling on, what PTT calls. tx: the channel allows transmitting (its tag); the system's listen only
// and a missing unit ID or talk group keep the transmit side off. bad_crc: the channel's Accept invalid CRC
static void trunk_params(p25_trunk_t *t, const p25_trunk_cfg_t *l, bool tx, bool bad_crc, p25_engine_cfg_t *cfg)
{
	p25_follow_cfg_t *c = &t->cfg;

	memset(c, 0, sizeof(*c));
	c->wacn = l->sys.wacn;		// the codeplug's "any" values are the follower's
	c->sysid = l->sys.sysid;
	c->nac = l->sys.cc_nac;
	if (l->sys.options & P25_TSYS_SKIP_ENC)
		c->flags |= P25_FOLLOW_SKIP_ENC;
	if (l->sys.options & P25_TSYS_PLAN_ONLY)
		c->flags |= P25_FOLLOW_PLAN_ONLY;
	if (l->follow_all)
		c->flags |= P25_FOLLOW_ALL_GROUPS;
	if (bad_crc)
		c->flags |= P25_FOLLOW_BAD_CRC;
	c->unit_id = (set.unit_id != 0 ? set.unit_id : l->unit_id) & 0xFFFFFFu;
	c->talk_group = l->talk_group;
	c->ngroups = l->ngroups;
	memcpy(t->groups, l->groups, (size_t)l->ngroups * sizeof(t->groups[0]));
	c->groups = t->groups;
	if (tx && !l->listen_only && c->unit_id != 0 && c->talk_group != 0)
		c->flags |= P25_FOLLOW_TX;
	if (l->sys.options & P25_TSYS_NO_REG)
		c->flags |= P25_FOLLOW_NO_REG;
	c->ncc = l->ctl_count;
	for (uint8_t i = 0; i < l->ctl_count; i++)
		t->cc[i] = (p25_follow_cc_t){ .hz = l->ctl[i].rx_hz, .tx_hz = l->ctl[i].tx_hz, .chan = l->ctl[i].chan,
					      .site = l->ctl_site[i] };
	c->cc = t->cc;
	c->iden_set = l->iden_set;
	for (uint8_t i = 0; i < P25_FOLLOW_IDENS; i++)
		t->iden[i] = (p25_follow_iden_t){ .base_hz = l->iden[i].base_hz, .spacing_hz = l->iden[i].spacing_hz,
						  .tx_off_hz = l->iden[i].tx_offset_hz, .slots = l->iden[i].slots,
						  .tdma = l->iden[i].type == P25_IDEN_TDMA };
	c->iden = t->iden;
	c->hold_ms = (uint32_t)l->sys.hold_s * 1000u;	// 0: no hold
	c->phase2 = radio_p25_p2_able() == RADIO_P25_P2_NONE;
	t->tdma_seen = 0;	// the follower's counts start again
	t->t_tdma = (uint16_t)((hal_millis() >> 6) - 0x8000u);	// no Phase 2 call skipped yet

	memset(cfg, 0, sizeof(*cfg));
	cfg->silence = SILENCE;
	cfg->rx_nac = cfg->tx_nac = l->sys.cc_nac;
	cfg->unit_id = c->unit_id;
	talk_lc(&cfg->tx_lc, false, l->talk_group);
	cfg->trunk = true;
	cfg->control_only = true;
	cfg->rx_soft = tx ? NULL : trunk_soft;
}

// A skipped Phase 2 call stays on the screen this long after its last grant, in t_tdma's 64 ms steps
#define RADIO_P25_PHASE2_STEPS	((3000 + 63) / 64)

uint8_t radio_p25_p2_able(void)
{
#if !CONFIG_P25_PHASE2
	return RADIO_P25_P2_NOT_BUILT;
#elif !P25_P2_RX
	return RADIO_P25_P2_MODEL;
#else
	if (board.air == NULL || (air_session_fit(board.air, &p25p2_air_mode) & AIR_FIT_RX) == 0)
		return RADIO_P25_P2_MODEL;
	return voice_play_can() ? RADIO_P25_P2_NONE : RADIO_P25_P2_NO_CODEC;
#endif
}

static void count(const p25_engine_view_t *ev);

#if P25_P2_RX
// â”€â”€ The Phase 2 receiver's hooks (provider's task): the call's fields, its voice to the DMR side's voice path â”€â”€
static void p2_fields(p25_p2_t *p, const p25p2_call_t *c)
{
	p->src = c->have_src ? c->src : 0;
	p->dst = c->have_dst ? c->dst : 0;
	p->unit = c->have_dst && !c->group;
	p->enc = p25p2_call_encrypted(c);
	p->known = c->have_alg || c->have_svc;
}

static void p2_play(p25_p2_t *p)
{
	if (!p->tried && p->known && !p->enc) {
		p->tried = true;
		p->begun = voice_play_begin();
		p25_timeline_metadata(0, 1u);
	}
}

static void p2_start(const p25p2_call_t *c, void *ctx)
{
	p25_p2_t *p = ctx;

	p2_fields(p, c);
	p2_play(p);
	p->active = true;
}

static void p2_update(const p25p2_call_t *c, void *ctx)
{
	p2_fields(ctx, c);
}

static void p2_voice(const uint8_t frame[P25P2_VOICE_BYTES], uint8_t errs, void *ctx)
{
	p25_p2_t *p = ctx;

	(void)errs;	// the voice path's FEC judges the frame again
#if CONFIG_AIR_RX_ADAPT
	if (!diag.p2_first_frame_ms)
		diag.p2_first_frame_ms = hal_millis();
#endif
	p2_play(p);
	if (p->begun) {
		p25_timeline_mark(P25_TIME_SUBMIT);
		voice_play_frame(frame);
#if CONFIG_AIR_RX_ADAPT
		diag.p2_submitted++;
		if (!diag.p2_first_submit_ms)
			diag.p2_first_submit_ms = hal_millis();
#endif
	}
#if CONFIG_AIR_RX_ADAPT
	else
		diag.p2_muted++;
#endif
}

static void p2_end(p25p2_why_t why, void *ctx)
{
	p25_p2_t *p = ctx;

	if (p->begun)
		voice_play_end();
	p->tried = p->begun = false;
	p->active = false;
	// Only the channel's own word ends the follow: a lost signal is the voice-lost timer's to judge, and a new talker
	// (P25P2_WHY_NONE) holds the channel
	if (why == P25P2_WHY_END_PTT || why == P25P2_WHY_IDLE || why == P25P2_WHY_HANGTIME)
		p->ends++;
}

static void p2_why(p25p2_why_t why, void *ctx)
{
	((p25_p2_t *)ctx)->why = (uint8_t)why;
}

static const p25p2_sink_t p2_sink = { p2_start, p2_update, p2_voice, p2_end, p2_why, NULL };
static const air_session_ops_t p2_ops = { NULL, NULL };	// receive only

// Radio task: the Phase 1 engine and voice path stop for a Phase 2 voice channel (stopped already when coming from
// another: from_p2), the slot's receiver opens there with the system's identity (its scrambler's seed) as the control
// channel gave it. cfg: the engine's set-up, kept for its start after
static void p2_open(p25_mem_t *m, uint8_t slot, const p25p2_sys_t *sys, const p25_engine_cfg_t *cfg, bool from_p2)
{
	p25_p2_t *p = &m->p2;
	p25_engine_hooks_t hooks;
	bool known = sys->wacn <= 0xFFFFFu && sys->sysid <= 0xFFFu && sys->nac != 0 && sys->nac != P25_NAC_ANY;

	if (from_p2) {
		hooks = p->hooks;
	} else {
		p25_engine_view_t ev;

		p25_engine_end(&m->eng);
		p25_engine_view(&m->eng, &ev);
		count(&ev);
		hooks = m->eng.hooks;
#if CONFIG_IMBE
		imbeVoiceEnd();
#endif
	}
	memset(p, 0, sizeof *p);	// (over the engine)
	p->cfg = *cfg;
	p->hooks = hooks;
	p25p2_rx_init(&p->rx, &p2_sink, p);
	p->rx.stats = p2_total;
	p->voice_seen = p2_total.voice;
	p25p2_rx_open(&p->rx, slot, known ? sys : NULL);
#if CONFIG_AIR_RX_ADAPT
	diag.p2_wacn = sys->wacn;
	diag.p2_sysid = sys->sysid;
	diag.p2_nac = sys->nac;
	diag.p2_slot = slot;
	diag.p2_seed_known = known;
	diag.p2_modem = voice_play_modem();
	diag.p2_tune_seq = diag.tune_seq;
	diag.p2_first_frame_ms = diag.p2_first_submit_ms = 0;
#endif
	p->why = P25P2_WHY_NO_SIGNAL;
	voice_play_open();
	p2_on = true;
	if (!air_session_open(&p->session, board.air, &p25p2_air_mode, &p->rx, p->frame, NULL, P25P2_BURST_SYMS, &p2_ops,
			      p))
		stats.begin_fails++;	// nothing heard: the follower's voice-lost timer brings it back
}

// The receiver closes (no hook after), its counts go to ours
static void p2_close(p25_mem_t *m)
{
	p25_p2_t *p = &m->p2;

	air_session_close(&p->session);
	p25p2_rx_close(&p->rx);
	stats.rx_calls += (uint16_t)(p->rx.stats.calls - p2_total.calls);
	stats.voice += (uint16_t)(p->rx.stats.voice - p2_total.voice);
	stats.voice_bad += (uint16_t)(p->rx.stats.voice_bad - p2_total.voice_bad);
	p2_total = p->rx.stats;
	voice_play_close();
#ifdef HAL_VOCODER_LEND_BYTES
	size_t len;
	(void)board.vocoder->lend(&len);	// its decoder's state is P25's again: the vocoder builds it anew after
#endif
	p2_on = false;
}

// After it, off a Phase 2 channel: the Phase 1 voice path and engine start again as they were (cfg: with the new
// squelch)
static void p1_again(p25_mem_t *m, const p25_engine_cfg_t *cfg)
{
	p25_engine_hooks_t h = m->p2.hooks;	// (before the voice path's memory covers it)
	p25_engine_cfg_t c = *cfg;

#if CONFIG_IMBE
	imbeVoiceBegin(&m->voice, P25_VOICE_FRAMES, TX_FRAMES);
#endif
	if (!p25_engine_begin(&m->eng, board.air, &c, &h, NULL))
		stats.begin_fails++;
	memset(&call_base, 0, sizeof(call_base));
	memset(&air_base, 0, sizeof(air_base));
	rx_calls_base = tx_calls_base = filler_base = 0;
}

// Radio task, inside the follower: what the slot's receiver heard since the last look
static void p2_follow(p25_mem_t *m, uint32_t now)
{
	p25_p2_t *p = &m->p2;
	p25_follow_t *f = &m->trunk.f;
	uint16_t voice = *(volatile uint16_t *)&p->rx.stats.voice;	// every frame heard, encrypted ones too
	uint8_t ends = p->ends;

	if (voice != p->voice_seen) {
		p->voice_seen = voice;
		p25_follow_slot(f, P25_FOLLOW_SLOT_VOICE, p->src, now);
	}
	if (p->enc && !p->enc_seen) {
		p->enc_seen = true;
		p25_follow_slot(f, P25_FOLLOW_SLOT_ENC, 0, now);
	}
	if (ends != p->ends_seen) {
		p->ends_seen = ends;
		p25_follow_slot(f, P25_FOLLOW_SLOT_END, 0, now);
	}
}

// What keeps the slot silent, for the view
static uint8_t p2_reason(const p25_p2_t *p)
{
	if (p->enc || p->why == P25P2_WHY_ENCRYPTED)
		return RADIO_P25_P2_ENCRYPTED;
	if (p->why == P25P2_WHY_WEAK)
		return RADIO_P25_P2_WEAK;
	if (p->why == P25P2_WHY_NO_SEED)
		return RADIO_P25_P2_NO_SEED;
	return RADIO_P25_P2_FOLLOWING;
}
#endif

uint8_t radio_p25_p2_why(void)
{
	uint8_t why = radio_p25_p2_able();
#if P25_P2_RX
	p25_mem_t *m = mem;

	if (why == RADIO_P25_P2_NONE && p2_on && m != NULL)
		why = p2_reason(&m->p2);
#endif
	return why;
}

#if CONFIG_P25_PHASE2
const p25p2_stats_t *radio_p25_p2_stats(void)
{
#if P25_P2_RX
	p25_mem_t *m = mem;

	return p2_on && m != NULL ? &m->p2.rx.stats : &p2_total;
#else
	return NULL;
#endif
}
#endif

#if CONFIG_AIR_RX_ADAPT
// Compare verified blocks at a series of gain settings. Hold during voice.
// Native-rate receive policy: start at the measured 6 dB baseline and use sensitivity at weak sites.
// A ten-second RSSI hysteresis prevents door openings or short fades from triggering gain sweeps.
static uint8_t native24_gain(const p25_follow_t *f, int16_t rssi, uint32_t now)
{
	uint8_t state = f->view.state;
	if (state == P25_FOLLOW_VOICE) {
		gain.previous_state = state;
		return atten_req;
	}
	if (state == P25_FOLLOW_HUNT || state == P25_FOLLOW_OFF) {
		gain.since = 0;
		gain.previous_state = state;
		return 0;
	}
	int16_t signal = rssi;
	if (rssi < 0 && diag.attenuation_db > 0 && now - diag.tune_ms > 300u)
		signal += diag.attenuation_db;
	uint8_t current = atten_req == 0 ? 0 : 6;
	if (!gain.since || gain.previous_state != state) {
		gain.previous_state = state;
		gain.since = now;
		current = (signal > -128 && signal <= -101) ? 0 : 6;
		gain.best = current;
		return current;
	}
	uint8_t desired = current;
	if (signal > -128 && signal <= -101)
		desired = 0;
	else if (signal >= -93 && signal < 0)
		desired = 6;
	if (gain.best != desired) {
		gain.best = desired;
		gain.since = now;
	}
	return now - gain.since >= 10000u ? desired : current;
}

static uint8_t automatic_gain(const p25_follow_t *f, int16_t rssi, uint32_t now)
{
	static const uint8_t levels[] = {15, 0, 9, 4, 21};
	uint8_t state = f->view.state;
	uint32_t good = f->view.blocks - f->view.crc_taken;
	bool weak = rssi < -103 && rssi > -128 && now - diag.tune_ms > 300u;
	if (state == P25_FOLLOW_HUNT || state == P25_FOLLOW_OFF) {
		// Start with the proven TEST36 gain. Retry at other gain settings
		// even if the control channel has never been acquired.
		if (gain.previous_state != state || !gain.since) {
			gain.since = now;
			gain.step = 0;
			gain.best = 15;
		}
		gain.previous_state = state;
		if (now - gain.since >= 15000u) {
			gain.step = (uint8_t)((gain.step + 1u) % 3u);
			gain.since = now;
		}
		return levels[gain.step];
	}
	if (state == P25_FOLLOW_VOICE) {
		gain.previous_state = state;
		return weak ? 0 : atten_req;
	}
	if (gain.hz == f->view.cc_hz && gain.since && gain.previous_state == P25_FOLLOW_VOICE) {
		gain.previous_state = state;
		gain.since = now;
		gain.blocks = good;
		return gain.holding ? gain.best : levels[gain.step];
	}
	if (gain.hz != f->view.cc_hz || !gain.since || gain.previous_state != state) {
		gain.hz = f->view.cc_hz;
		gain.since = now;
		gain.blocks = good;
		gain.best = atten_req;
		gain.best_rate = 0;
		gain.holding = true;
		gain.previous_state = state;
		return atten_req;
	}
	uint32_t window = now - gain.since;
	if (window < (gain.holding ? 15000u : 3000u))
		return atten_req;
	uint32_t rate = (good - gain.blocks) * 1000u / window;
	gain.since = now;
	gain.blocks = good;
	if (gain.holding) {
		// Keep a satisfactory lock. Only sweep after a full stable window.
		if (rate >= 20)
			return atten_req;
		gain.holding = false;
		gain.best_rate = rate > 255u ? 255u : (uint8_t)rate;
		gain.best = atten_req;
		gain.step = 0;
		return weak ? 0 : levels[0];
	}
	if (rate > (uint32_t)gain.best_rate + 1u) {
		gain.best_rate = rate > 255u ? 255u : (uint8_t)rate;
		gain.best = atten_req;
	}
	if (rate >= 28 || ++gain.step >= sizeof levels) {
		gain.holding = true;
		return gain.best;
	}
	return levels[gain.step];
}
#endif

// Radio task: a retune the follower asked is carried out (the receiver, the engine's squelch for a group call, the
// engine told), then the follower is told and ticked. From begin and every tick
static void trunk_service(p25_mem_t *m, int16_t rssi_dbm)
{
	static const subtone_t no_tone = { TONE_NONE, 0 };
	p25_trunk_t *t = &m->trunk;
	uint32_t now;

#if P25_P2_RX
	// An engine that failed to reopen after a Phase 2 call tries again, or the control channel stays unheard
	if (!p2_on && !air_session_is_open(&m->eng.session)) {
		p25_engine_cfg_t c = m->eng.cfg;
		p25_engine_hooks_t h = m->eng.hooks;

		if (p25_engine_begin(&m->eng, board.air, &c, &h, NULL))
			p25_engine_retuned(&m->eng);
	}
#endif
	if (t->done != t->want) {
		uint8_t want = t->want;

		__atomic_signal_fence(__ATOMIC_SEQ_CST);
		uint32_t hz = t->hz;
		p25_engine_cfg_t c = *engine_cfg(m);

		c.control_only = t->what == P25_FOLLOW_TUNE_CONTROL;
#if CONFIG_AIR_RX_ADAPT
		rf_restore();
		choose_dsp(c.control_only, hal_millis());
#endif
		c.rx_tgid = t->what == P25_FOLLOW_TUNE_GROUP || t->what == P25_FOLLOW_TUNE_TALK ? (uint16_t)t->id : 0u;
#if P25_P2_RX
		// A call on a two-slot carrier: its slot's receiver instead of the Phase 1 engine, opened after the tune
		uint8_t slot = t->what == P25_FOLLOW_TUNE_GROUP || t->what == P25_FOLLOW_TUNE_UNIT ? t->slot : 0xFF;
		p25p2_sys_t tune_sys = t->tune_sys;
		bool was_p2 = p2_on;

		if (was_p2)
			p2_close(m);
#endif
		t->done = want;
		p25_timeline_mark(P25_TIME_TUNE_START);
		// A frequency the radio can't receive stays untuned: the follower hears nothing there and moves on
		if (hz != 0 && board_in_band(hz, false) && !radio_listen_band(hz)) {
			if (board.radio->rx(hz, RADIO_BW_12K5, &no_tone)) {
				p25_timeline_mark(P25_TIME_TUNED);
#if CONFIG_AIR_RX_ADAPT
				diag.tuned_hz = hz;
				air_trace_frequency(hz);
				diag.tune_ms = hal_millis();
				diag.tune_seq++;
				atten_last = 255;
				rf_apply();
#endif
			} else {
#if CONFIG_AIR_RX_ADAPT
				diag.tune_fail++;
#endif
				stats.trunk_untuned++;
			}
		} else {
			stats.trunk_untuned++;
		}
		stats.trunk_retunes++;
#if P25_P2_RX
		if (slot != 0xFF) {
			p2_open(m, slot, &tune_sys, &c, was_p2);
		} else if (was_p2) {
			p1_again(m, &c);
		} else
#endif
		{
			p25_engine_set(&m->eng, &c);
			p25_engine_retuned(&m->eng);
		}
#if P25_TIMELINE
		if (hz && diag.tuned_hz == hz) p25_timeline_mark(P25_TIME_PROVIDER);
#endif
		t->owed = true;
	}
	if (!enter(&t->in_radio, &t->in_prov))
		return;
	now = hal_millis();
#if CONFIG_AIR_RX_ADAPT
	if ((int32_t)(now - trace_until) >= 0 || ttx) air_trace_stop();
	bool automatic = (int32_t)(now - dsp_until) >= 0 && !ttx;
	t->cfg.experimental_rx = automatic;
	t->cfg.terminator_mode = ttx ? P25_TERM_LEGACY : automatic ? P25_TERM_SYNC : term_req;
	p25_rx_terminator_mode = t->cfg.terminator_mode;
	diag.term_mode = t->cfg.terminator_mode;
    uint16_t timing = automatic || ttx || !dsp_pair_req ? 0 : (uint16_t)(dsp_profile_req >> 20);
    diag.timing = timing;
    t->cfg.acquire_ms = (timing & 7u) * 500u;
    t->cfg.rejoin_ms = ((timing >> 3) & 7u) * 200u;
    // Standalone receive uses the startup guard; leased tests can override it.
    t->cfg.term_guard_ms = automatic ? 600u : ((timing >> 6) & 7u) * 100u;
    t->cfg.reply_ms = (timing >> 9) * 500u;
	choose_dsp(engine_cfg(m)->control_only, now);
	if (diag.tuned_hz)
		rf_apply();
	if (automatic || ttx) {
		retention_req = ttx ? 0 : 2;
        int8_t field_db = radio_p25_field_attenuation();
        if (ttx || field_db >= 0) {
            atten_req = ttx ? 0 : (uint8_t)field_db;
            gain.since = 0;
        } else {
            atten_req = radio_p25_rate_requested == 2 ? native24_gain(&t->f, rssi_dbm, now) :
                automatic_gain(&t->f, rssi_dbm, now);
        }
	} else {
		gain.since = 0;
	}
	t->cfg.voice_lost_ms = !ttx && retention_req ? 1000u + (uint32_t)retention_req * 500u : 0;
	diag.retention_ms = t->cfg.voice_lost_ms ? t->cfg.voice_lost_ms : P25_FOLLOW_VOICE_LOST_MS;
	bool control_only = engine_cfg(m)->control_only;
    uint8_t attenuation = !automatic && !ttx && !control_only && voice_atten_req != 255 ? voice_atten_req : atten_req;
    if (atten_last != attenuation) {
        gain_restore();
        diag.attenuation_db = board.radio->rx_attenuation ? board.radio->rx_attenuation(attenuation) : -1;
        atten_last = attenuation;
    }
    if (!ttx && diag.tuned_hz)
        gain_apply(!automatic && dsp_pair_req && (gain_mode_req & (control_only ? 1u : 2u)) &&
                   diag.attenuation_db >= 0);
#endif
	if (t->owed) {
		t->owed = false;
		p25_follow_retuned(&t->f, now);
	}
	if (t->talk_end) {
		t->talk_end = false;
		p25_follow_talk_end(&t->f, now);
	}
	if (t->ptt_done != t->ptt_seq) {
		t->ptt_done = t->ptt_seq;
		p25_follow_ptt(&t->f, t->ptt, now);
	}
#if P25_P2_RX
	if (p2_on)
		p2_follow(m, now);
#endif
	#if CONFIG_AIR_RX_ADAPT
	if (automatic && rssi_dbm < 0 && diag.attenuation_db > 0 && now - diag.tune_ms > 300u)
		rssi_dbm += diag.attenuation_db;
#endif
	p25_follow_signal(&t->f, rssi_dbm, now);
	p25_follow_tick(&t->f, now);
	// Snapshot while the provider is excluded. The engine storage is reused on a Phase 2 call.
	air_framer_stats_t fr = { 0 };
	if (!P2_ON)
		fr = m->eng.session.fr.stats;
	leave(&t->in_radio);
	// The copy other tasks read (radio_p25_trunk_view); the provider's task may be writing the follower's view, which
	// p25_follow_view waits out
	tview.seq++;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	tview.fr = fr;
	p25_follow_view(&t->f, &tview.v);
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	tview.seq++;
	if ((uint8_t)tview.v.tdma != t->tdma_seen) {
		t->tdma_seen = (uint8_t)tview.v.tdma;
		t->t_tdma = (uint16_t)(now >> 6);
	} else if ((uint16_t)((now >> 6) - t->t_tdma) >= RADIO_P25_PHASE2_STEPS) {
		// Expired: held half the range back, so the 16-bit stamp never wraps round to look recent (every 70 min)
		t->t_tdma = (uint16_t)((now >> 6) - 0x8000u);
	}
}

void radio_p25_trunk_view(radio_p25_trunk_view_t *out)
{
	uint8_t seq;

	do {
		seq = tview.seq;
		__atomic_signal_fence(__ATOMIC_SEQ_CST);
		out->fr = tview.fr;
		out->v = tview.v;
		__atomic_signal_fence(__ATOMIC_SEQ_CST);
	} while ((seq & 1u) || seq != tview.seq);
	out->seq = seq;
	out->on = trunk;
	out->retunes = stats.trunk_retunes;
	out->untuned = stats.trunk_untuned;
	out->skips = stats.trunk_skips;
	out->tx = trunk && ttx;
	out->bursts = stats.trunk_bursts;
	out->burst_refused = stats.trunk_burst_refused;
}

#if CONFIG_AIR_RX_ADAPT
// A short-lived RX-only bench control. Renewal is required while a test runs.
bool radio_p25_rate_arm(uint8_t mode)
{
	// Existing host clients may acknowledge the native rate; a trunk receiver no longer needs to be armed.
	return (mode == 0 || mode == 2) && (!mode || (radio_p25_trunked() && !ttx));
}

bool radio_p25_trace_lease(uint8_t mode)
{
	if (mode == 0) {
		air_trace_stop();
		return true;
	}
	if (mode > 10 || !radio_p25_trunked() || ttx)
		return false;
	trace_until = hal_millis() + 10000u;
	if (mode != 4) {
		air_trace_frequency(diag.tuned_hz);
		air_trace_start(mode);
	}
	return true;
}
static bool valid_dsp_mode(uint16_t mode)
{
	return !(mode & AIR_EXP_CONFIG ?
		(mode & ~AIR_EXP_VALID_MASK) || (mode & AIR_EXP_SYNC_MASK) == 3 ||
		  (mode & AIR_EXP_PHASE_MASK) == AIR_EXP_PHASE_MASK :
		mode > AIR_EXP_VOICE_LEVEL_PHASE || mode == 6 || mode == 7);
}

static bool dsp_experiment(uint16_t mode, uint16_t voice, uint8_t retention, uint8_t attenuation, uint32_t profile, bool paired, uint8_t gain_mode, uint8_t voice_atten)
{
	uint8_t term = retention >> 6;
	uint8_t hold = retention & 0x3Fu;
	if (gain_mode > 3 || (voice_atten != 255 && voice_atten > 21) || !valid_dsp_mode(mode) || (paired && !valid_dsp_mode(voice)) || hold > 8 || attenuation > 21 ||
	    ((paired || mode || retention || attenuation) && (!radio_p25_trunked() || ttx)))
		return false;
	term_req = term;
	retention_req = hold;
	atten_req = attenuation;
	dsp_mode_req = mode;
	dsp_voice_req = voice;
	dsp_profile_req = profile;
	dsp_pair_req = paired;
    gain_mode_req = gain_mode;
    voice_atten_req = voice_atten;
	dsp_until = hal_millis() + 10000u;
	choose_dsp(mem && radio_p25_trunked() && engine_cfg(mem)->control_only, hal_millis());
	return true;
}

bool radio_p25_dsp_experiment(uint16_t mode, uint8_t retention, uint8_t attenuation)
{
	return dsp_experiment(mode, 0, retention, attenuation, 0xFFu, false, 0, 255);
}

bool radio_p25_dsp_pair(uint16_t control, uint16_t voice, uint8_t retention, uint8_t attenuation,
		uint8_t af, uint8_t bw, uint8_t afc, uint8_t cc_eq, uint8_t voice_eq, uint8_t fec, uint16_t timing, uint8_t gain_mode, uint8_t voice_atten)
{
	if (timing > 0xFFFu || (af != 0xFFu && af > 15) || bw > 3 || afc > 2 || cc_eq >= AIR_RX_EQ_PROFILE_COUNT ||
	    voice_eq >= AIR_RX_EQ_PROFILE_COUNT || fec > 3)
		return false;
	uint32_t profile = af | ((uint32_t)bw << 8) | ((uint32_t)afc << 10) | ((uint32_t)cc_eq << 12) |
		((uint32_t)voice_eq << 15) | ((uint32_t)fec << 18) | ((uint32_t)timing << 20);
	return dsp_experiment(control, voice, retention, attenuation, profile, true, gain_mode, voice_atten);
}
#endif

bool radio_p25_trunk_tx(void)
{
	return radio_p25_trunked() && ttx;
}

uint8_t radio_p25_trunk_ptt(bool down)
{
	// By P25_TALK_*
	static const uint8_t WHY[] = { RADIO_TRUNK_WHY_NONE, RADIO_TRUNK_WHY_OFF, RADIO_TRUNK_WHY_NO_CC, RADIO_TRUNK_WHY_NOT_REG,
				       RADIO_TRUNK_WHY_BLOCKED };
	p25_trunk_t *t;
	uint8_t why = RADIO_TRUNK_WHY_OFF;

	if (!radio_p25_trunked())
		return why;
	t = &mem->trunk;
	if (down) {
		why = WHY[p25_follow_can_talk(&tview.v, t->cfg.flags)];
		twhy = why;
		if (why != RADIO_TRUNK_WHY_NONE)
			return why;
	}
	// The follower takes it at the radio task's next turn inside it (trunk_service)
	t->ptt = down;
	t->ptt_seq++;
	return RADIO_TRUNK_WHY_NONE;
}

uint8_t radio_p25_trunk_talk(uint32_t *hz)
{
	p25_trunk_t *t;

	if (!radio_p25_trunked())
		return RADIO_P25T_FAIL;
	t = &mem->trunk;
	if (t->ptt_done != t->ptt_seq)
		return RADIO_P25T_WAIT;		// PTT not yet with the follower
	switch (tview.v.req) {
	case P25_REQ_WAIT:
	case P25_REQ_QUEUED:
		return RADIO_P25T_WAIT;
	case P25_REQ_TALK:
		if (t->done != t->want || t->owed)
			return RADIO_P25T_WAIT;	// the receiver not yet on the voice channel
		*hz = tview.v.talk_hz;
		return RADIO_P25T_GO;
	case P25_REQ_DENIED:
		twhy = RADIO_TRUNK_WHY_DENIED;
		break;
	case P25_REQ_NO_CHAN:
		twhy = RADIO_TRUNK_WHY_NO_CHAN;
		break;
	case P25_REQ_TIMEOUT:
		twhy = RADIO_TRUNK_WHY_NO_ANSWER;
		break;
	default:
		// Not taken (the follower lost the control channel or the registration meanwhile, or blocked the system)
		twhy = tview.v.reg == P25_REG_BLOCKED ? RADIO_TRUNK_WHY_BLOCKED :
		       tview.v.state == P25_FOLLOW_HUNT ? RADIO_TRUNK_WHY_NO_CC : RADIO_TRUNK_WHY_NOT_REG;
		break;
	}
	return RADIO_P25T_FAIL;
}

void radio_p25_trunk_talk_end(void)
{
	if (radio_p25_trunked())
		mem->trunk.talk_end = true;
}

uint32_t radio_p25_trunk_burst_hz(void)
{
	p25_trunk_t *t;

	if (!radio_p25_trunked())
		return 0;
	t = &mem->trunk;
	return t->burst_done != t->burst_want ? t->burst_hz : 0;
}

// The NAC we send: the system's, or the one the control channel was heard on where the system's is any
static void trunk_tx_nac(p25_mem_t *m)
{
	if (m->eng.cfg.tx_nac == P25_NAC_ANY && tview.v.nac != 0 && tview.v.nac != P25_NAC_ANY) {
		p25_engine_cfg_t c = m->eng.cfg;

		c.tx_nac = tview.v.nac;
		p25_engine_set(&m->eng, &c);
	}
}

bool radio_p25_trunk_burst_start(void)
{
	p25_trunk_t *t;
	uint8_t want;

	if (!radio_p25_trunked())
		return false;
	t = &mem->trunk;
#if P25_P2_RX
	if (p2_on) {
		radio_p25_trunk_burst_drop();	// the Phase 1 engine is off on a Phase 2 voice channel
		return false;
	}
#endif
	want = t->burst_want;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	trunk_tx_nac(mem);
	bool ok = p25_engine_tx_burst(&mem->eng, t->burst);
	t->burst_done = want;
	if (ok)
		stats.trunk_bursts++;
	else
		stats.trunk_burst_refused++;
	return ok;
}

void radio_p25_trunk_burst_drop(void)
{
	if (radio_p25_trunked()) {
		mem->trunk.burst_done = mem->trunk.burst_want;
		stats.trunk_burst_refused++;
	}
}
#endif

bool radio_p25_begin(const channel_t *ch, uint16_t number, uint32_t own_id)
{
	p25_engine_cfg_t cfg;
	static const p25_engine_hooks_t no_voice;
	const p25_engine_hooks_t *hooks = &no_voice;

	radio_p25_end();
	stats.begins++;
	mem = mem_get();
	if (mem == NULL || board.air == NULL || p25_engine_fit(board.air) == 0) {
		mem = NULL;
		stats.begin_fails++;
		return false;
	}
#if CONFIG_P25_TRUNK
	p25_engine_hooks_t th;

	trunk = ch->kind == CODEPLUG_KIND_P25_TRUNK;
	if (trunk) {
		// The codeplug's set-up goes where the voice path's memory will be: read and turned into the follower's
		// before that starts
		if (!p25_trunk_load(number, ch, &mem->load)) {
			trunk = false;
			mem = NULL;
			stats.begin_fails++;
			return false;
		}
		// A receive-only provider, or no voice codec: listen only (no registration, no voice requests)
		trunk_params(&mem->trunk, &mem->load,
			     CONFIG_IMBE && !ch->rx_only && (p25_engine_fit(board.air) & AIR_FIT_TX) != 0,
			     ch->accept_bad_crc, &cfg);
		ttx = (mem->trunk.cfg.flags & P25_FOLLOW_TX) != 0;
	} else
#endif
		radio_p25_params(ch, number, own_id, &cfg);
#if CONFIG_IMBE
	imbeVoiceBegin(&mem->voice, P25_VOICE_FRAMES, TX_FRAMES);	// a call plays once a whole LDU is queued
	hooks = &voice_hooks;
#endif
	conv_hz = ch->rx_hz;
#if CONFIG_P25_TRUNK
	if (trunk) {
		p25_trunk_t *t = &mem->trunk;

		th = *hooks;
		th.rx_unit = trunk_unit;
		th.rx_call = trunk_call;
		hooks = &th;
		t->want = t->done = 0;
		t->burst_want = t->burst_done = 0;
		t->ptt = t->talk_end = false;
		t->ptt_seq = t->ptt_done = 0;
		twhy = RADIO_TRUNK_WHY_NONE;
		t->owed = false;
		t->in_prov = t->in_radio = 0;
#if P25_P2_RX
		t->slot = 0xFF;
		p2_on = false;
#endif
		memset(&tview, 0, sizeof(tview));
		// Before the engine: its first unit may come at once. Its first tune is carried out below
		p25_follow_begin(&t->f, &t->cfg, &follow_hooks, t, hal_millis());
	}
#endif
#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
	// Every receive-only trunked P25 channel uses the native discriminator clock.
	radio_p25_rate_requested = trunk && ch->rx_only && !ttx ? 2u : 0u;
#endif
	if (!p25_engine_begin(&mem->eng, board.air, &cfg, hooks, NULL)) {
#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
		radio_p25_rate_requested = 0;
#endif
#if CONFIG_P25_TRUNK
		if (trunk)
			p25_follow_end(&mem->trunk.f);
		trunk = false;
#endif
#if CONFIG_IMBE
		imbeVoiceEnd();
#endif
		mem = NULL;
		stats.begin_fails++;
		return false;
	}
#if CONFIG_P25_TRUNK
	if (trunk)
		trunk_service(mem, 0);
#endif
	memset(&call_base, 0, sizeof(call_base));
	memset(&air_base, 0, sizeof(air_base));
	rx_calls_base = tx_calls_base = filler_base = 0;
	return true;
}

// The engine's counters into ours; they restart with each engine, so ours add what moved since the last look
static void count(const p25_engine_view_t *ev)
{
	const p25_call_stats_t *c = &mem->eng.rx.stats;
	const air_session_stats_t *a = &mem->eng.session.stats;

	stats.rx_calls += ev->rx_calls - rx_calls_base;
	stats.tx_calls += ev->tx_calls - tx_calls_base;
	stats.tx_filler += ev->tx_filler - filler_base;
	rx_calls_base = ev->rx_calls;
	tx_calls_base = ev->tx_calls;
	filler_base = ev->tx_filler;

	stats.units += c->units - call_base.units;
	stats.voice += c->voice - call_base.voice;
	stats.voice_bad += c->voice_bad - call_base.voice_bad;
#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
	diag.p1_voice += c->voice - call_base.voice;
	diag.p1_voice_bad += c->voice_bad - call_base.voice_bad;
#endif
	stats.voice_bits += c->voice_bits - call_base.voice_bits;
	stats.lc_fail += c->lc_fail - call_base.lc_fail;
	stats.es_fail += c->es_fail - call_base.es_fail;
	stats.rx_chunks += a->rx_chunks - air_base.rx_chunks;
	stats.tx_underruns += a->tx_underruns - air_base.tx_underruns;
	stats.tx_syms += a->tx_syms - air_base.tx_syms;
	stats.tx_failed += a->tx_failed - air_base.tx_failed;
	call_base = *c;
	air_base = *a;
}

void radio_p25_end(void)
{
	p25_timeline_end(253u);
	p25_engine_view_t ev;
#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
	radio_p25_rate_requested = 0;
	p25_tsbk_hard_only = 0;
	air_softmodem_eq_experiment = 0;
	air_softmodem_eq_profile = 0;
	p25_voice_fec_profile = 0;
	rf_restore();
	dsp_mode_req = 0;
	dsp_pair_req = false;
    gain_mode_req = 0;
    voice_atten_req = 255;
	dsp_profile_req = 0xFFu;
	dsp_until = 0;
	if (atten_last != 0 && atten_last != 255 && board.radio->rx_attenuation)
		board.radio->rx_attenuation(0);
	atten_last = 255;
	retention_req = atten_req = term_req = 0;
	p25_rx_terminator_mode = P25_TERM_LEGACY;
	gain.since = 0;
	history_seq++;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	memset(history, 0, sizeof history);
	history_tune = history_ms = 0;
	__atomic_signal_fence(__ATOMIC_SEQ_CST);
	history_seq++;
	diag.tuned_hz = 0;
	air_trace_stop();
#endif

	if (mem == NULL) {
		return;
	}
#if P25_P2_RX
	if (p2_on) {
		p2_close(mem);	// (the engine stopped, and was counted, when the receiver opened)
	} else
#endif
	{
		p25_engine_end(&mem->eng);	// the provider calls nothing after its close
		p25_engine_view(&mem->eng, &ev);
		count(&ev);
	}
	if (!radio_p25_trunked())
		conv_keep();
#if CONFIG_P25_TRUNK
	if (trunk) {
		p25_follow_end(&mem->trunk.f);
		trunk = false;
		tview.seq++;
		tview.v.state = P25_FOLLOW_OFF;
		tview.seq++;
	}
#endif
#if CONFIG_IMBE
	imbeVoiceEnd();
#endif
	mem = NULL;			// the memory goes back (a lending vocoder rebuilds its state at its next call)
}

bool radio_p25_running(void)
{
	return mem != NULL;
}

void radio_p25_retuned(void)
{
	if (mem != NULL) {
#if P25_P2_RX
		if (p2_on) {
			air_session_retuned(&mem->p2.session);
			return;
		}
#endif
		p25_engine_retuned(&mem->eng);
	}
}

void radio_p25_apply(const channel_t *ch, uint16_t number, uint32_t own_id)
{
	p25_engine_cfg_t cfg;

	p25_engine_t *e = engine();

	if (e == NULL || radio_p25_trunked() || p25_engine_tx_state(e) != AIR_TX_IDLE) {
		return;		// (a trunked channel's parameters are its system's, and the follower sets the squelch)
	}
	radio_p25_params(ch, number, own_id, &cfg);
	p25_engine_set(e, &cfg);
}

// What the screen shows of the parameters: the NAC heard and what PTT calls. Those in force while the engine runs (a
// stored channel's own), else the settings
static void settings_view(radio_p25_view_t *n)
{
	radio_p25_settings_t s = set;

	if (mem != NULL)
		cfg_settings(engine_cfg(mem), &s);
	n->rx_nac = s.rx_nac;
	n->talk = s.tx_dst;
	if (s.unit_call)
		n->flags |= RADIO_P25_TALK_UNIT;
}

bool radio_p25_poll(radio_p25_view_t *v, int16_t rssi_dbm)

{
	p25_engine_view_t ev;
	radio_p25_view_t n;

	if (mem == NULL) {
		n = *v;		// the last call heard stays
		n.flags = 0;
		n.tx = AIR_TX_IDLE;
		n.trunk = RADIO_P25_TRUNK_OFF;
		n.p2 = RADIO_P25_P2_NONE;
		settings_view(&n);
		bool changed = memcmp(&n, v, sizeof(n)) != 0;
		*v = n;
		return changed;
	}
#if CONFIG_P25_TRUNK
	if (trunk)
		trunk_service(mem, rssi_dbm);
#else
	(void)rssi_dbm;
#endif
#if CONFIG_IMBE
	imbeVoicePoll();
#endif
	memset(&ev, 0, sizeof(ev));
	ev.tx = AIR_TX_IDLE;
	if (!P2_ON) {
		p25_engine_view(&mem->eng, &ev);
		count(&ev);
	}
	memset(&n, 0, sizeof(n));
	n.flags = RADIO_P25_ON;
	n.tx = ev.tx;
#if P25_P2_RX
	if (p2_on) {
		// The slot's call as its receiver has it, on the control channel's NAC
		const p25_p2_t *p = &mem->p2;

		if (p->active) {
			n.flags |= RADIO_P25_RX;
			if (p->begun && !p->enc)
				n.flags |= RADIO_P25_PLAYED;
		}
		if (p->enc)
			n.flags |= RADIO_P25_ENC;
		if (p->unit)
			n.flags |= RADIO_P25_UNIT;
		n.nac = tview.v.nac;
		// A field the slot hasn't given yet (abbreviated messages come late): the grant's
		n.src = p->src != 0 ? p->src : tview.v.src;
		n.dst = p->dst != 0 ? p->dst : tview.v.unit_call ? tview.v.dst : tview.v.tg;
		if (p->dst == 0 && tview.v.unit_call)
			n.flags |= RADIO_P25_UNIT;
		n.p2 = p2_reason(p);
	} else
#endif
	{
		if (ev.rx_active) {
			n.flags |= RADIO_P25_RX;
			if (ev.rx_played)
				n.flags |= RADIO_P25_PLAYED;
		}
		if (ev.rx.have_alg && ev.rx.algid != P25_ALGID_CLEAR)
			n.flags |= RADIO_P25_ENC;
		if (ev.rx.late)
			n.flags |= RADIO_P25_LATE;
		bool unit = ev.rx.have_lc && ev.rx.lc.lcf == P25_LCF_UNIT;
		if (unit)
			n.flags |= RADIO_P25_UNIT;
		n.nac = ev.rx.nac;
		n.src = ev.rx.have_lc ? ev.rx.lc.src : 0;
		n.dst = unit ? ev.rx.lc.dst : ev.rx.lc.tgid;
	}
#if CONFIG_P25_TRUNK
	if (trunk) {
		n.trunk = tview.v.state;
		if (ttx)
			n.flags |= RADIO_P25_TRUNK_TX;
		n.treg = tview.v.reg;
		n.treq = tview.v.req;
		n.tsys_ok = tview.v.sys_ok;
		// Most recent two-second interval, reset on every retune.
		n.cc_quality = tview.v.quality;
		n.twhy = twhy;
		// Grants and updates of a Phase 2 call repeat while it lasts: the notice stays that long, then a moment. Not
		// the view's last refusal: another wanted call refused for another reason would make the notice flicker
		if (n.trunk == RADIO_P25_TRUNK_CONTROL &&
		    (uint16_t)((hal_millis() >> 6) - mem->trunk.t_tdma) < RADIO_P25_PHASE2_STEPS) {
			uint8_t why = radio_p25_p2_able();	// asked again, not kept: no RAM for it

			n.p2 = why != RADIO_P25_P2_NONE ? why : RADIO_P25_P2_NOT_BUILT;
		}
		// On the voice channel before the call's fields are in: the grant's
		if (n.trunk == RADIO_P25_TRUNK_VOICE && (n.flags & RADIO_P25_RX) == 0) {
			n.dst = tview.v.unit_call ? tview.v.dst : tview.v.tg;
			if (tview.v.unit_call)
				n.flags |= RADIO_P25_UNIT;
		}
	}
#endif
	#if CONFIG_AIR_RX_ADAPT && CONFIG_P25_TRUNK
	// sys_ok is a transmit authorization flag, deliberately false on public-safety systems.
	// The verified network identity and wanted clear group grant suffice for receive history.
	if (trunk && !ttx && tview.v.wacn == 0xBEE00u && tview.v.sysid == 0x2AEu &&
	    tview.v.state == P25_FOLLOW_VOICE && !tview.v.unverified && !tview.v.unit_call &&
	    !tview.v.enc && !(n.flags & RADIO_P25_ENC) && tview.v.tg) {
		uint32_t src = (n.flags & RADIO_P25_RX) && n.src ? n.src : tview.v.src;
		remember_caller(src ? src : RADIO_P25_HISTORY_TG | tview.v.tg);
	}
	if (n.flags != diag.flags) {
		diag.flags = n.flags;
		diag.flags_ms = hal_millis();
		diag.flags_seq++;
	}
	if (n.src != v->src) {
		diag.src_ms = hal_millis();
		diag.src_seq++;
	}
#endif
	settings_view(&n);
	bool changed = memcmp(&n, v, sizeof(n)) != 0;
	*v = n;
	return changed;
}

// The voice path encodes the mic from the header on, so the first voice frames are ready when the engine asks
static void voice_tx(bool on)
{
#if CONFIG_IMBE
	imbeVoiceTx(on);
#else
	(void)on;
#endif
}

bool radio_p25_trunked(void)
{
#if CONFIG_P25_TRUNK
	return mem != NULL && trunk;
#else
	return false;
#endif
}

bool radio_p25_tx_prepare(void)
{
	if (engine() == NULL) {
		return false;
	}
#if CONFIG_P25_TRUNK
	// On a trunked channel only on the voice channel granted to us
	if (trunk) {
		if (tview.v.req != P25_REQ_TALK || tview.v.reg == P25_REG_BLOCKED) {
			return false;
		}
		trunk_tx_nac(mem);
	}
#endif
	if (!p25_engine_tx_prepare(&mem->eng)) {
		return false;
	}
	voice_tx(true);
	modem_pcm_tx(true);
	return true;
}

bool radio_p25_tx_go(void)
{
	p25_engine_t *e = engine();

	return e != NULL && p25_engine_tx_go(e);
}

void radio_p25_tx_stop(void)
{
	p25_engine_t *e = engine();

	if (e != NULL) {
		voice_tx(false);	// the engine fills the LDU on air with silence
		p25_engine_tx_stop(e);
	}
}

void radio_p25_tx_abort(void)
{
	p25_engine_t *e = engine();

	if (e != NULL) {
		voice_tx(false);
		p25_engine_tx_abort(e);
	}
}

uint8_t radio_p25_tx_state(void)
{
	p25_engine_t *e = engine();

	return e != NULL ? (uint8_t)p25_engine_tx_state(e) : (uint8_t)AIR_TX_IDLE;
}

void radio_p25_tx_clear(void)
{
	p25_engine_t *e = engine();

	if (e != NULL) {
		voice_tx(false);
		p25_engine_tx_clear(e);
		modem_pcm_tx(false);	// the engine is off the air: the board's tx_off has run
	}
}

static bool p25_tx_failed(void)
{
	p25_engine_t *e = engine();

	return e != NULL && p25_engine_tx_failed(e);
}

const radio_air_ops_t radio_p25_air = {
	radio_p25_running, p25_no_tx, radio_p25_tx_prepare, radio_p25_tx_go, radio_p25_tx_stop, radio_p25_tx_abort,
	radio_p25_tx_state, radio_p25_tx_clear, p25_tx_failed,
};

#ifndef HAL_VOCODER_LEND_BYTES
void *radio_p25_idle_mem(size_t *len)
{
	*len = sizeof(own_mem);
	return mem == NULL ? &own_mem : NULL;
}
#endif

void radio_p25_stats(radio_p25_stats_t *out)
{
	*out = stats;
}

void radio_p25_reset_stats(void)
{
	memset(&stats, 0, sizeof(stats));
}

#endif	// CONFIG_P25
