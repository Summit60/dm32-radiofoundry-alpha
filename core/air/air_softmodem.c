// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The soft modem's receiver (air_softmodem.h, docs/spec/air-interface.md 6).
//
// Input samples (a slope tap's integrated first) -> minus the tap's offset -> polyphase interpolator to five samples
// per symbol -> integrate and dump -> the line (a ring of the last 28 symbols of filtered samples). On every filtered
// sample the newest symbol spaced samples in the line are fitted to each sync pattern (sample = offset + level x
// pattern); where the fit's error passes through a minimum, that sample is a symbol center, and the fit's level and
// offset are the signal's.
// Symbols leave from the far end of the line, so a sync is sampled on the timing it gave; a slope tap's are sliced
// from the sums before and after them there (TWO_K, below).
//
// The cost is per filtered sample (24,000 a second at 4800 symbols), so that path is kept short (../dsp/fxp.h has
// the rules and the kernels): the fit runs only where a gate of one bit per symbol says a pattern can be there, the
// input history is laid out twice so the interpolator reads one run, and nothing in it divides or needs 64 bits.
#include "air_softmodem.h"

#include <string.h>

#include "../dsp/fxp.h"
#include "air_syms.h"
#if CONFIG_AIR_RX_ADAPT
#include "../radio/tones.h"
#endif

// The per-sample path: the linker may place hot code where the processor runs it fastest (a GD32F30x runs only its
// first 256 KB of flash without wait states)
#define SM_HOT	__attribute__((hot, noinline))

#define SPS		AIR_SOFTMODEM_SPS
#define LINE		AIR_SOFTMODEM_LINE
#define TAPS		AIR_SOFTMODEM_TAPS
#define EQ_MAX		AIR_SOFTMODEM_EQ_MAX
_Static_assert((EQ_MAX & (EQ_MAX - 1)) == 0, "the equalizer's ring is a power of two");
#define PHASES		12			// interpolator phases per input sample
#define LINE_LVL	16			// line units per symbol level at nominal: +3 is 48, headroom to 127
#define EMIT_AT		(LINE - 2 * SPS)	// a symbol leaves when its center is this far back
#define Q_NONE		0xFFFFu
// A fit's error: 256 x the mean square distance of the samples from the fitted line, in symbol levels. 92 is 0.6
// of a level RMS, where slicing already fails often: a sync worse than that gives no timing worth taking
#define Q_MAX		92
// ... but a CTCSS tone under the sync is part of that distance: 650 Hz of a tone near 250 Hz takes a sync to 99-130,
// and the tones near a multiple of the frame rate come to every sync at the same place, so a call stayed unlocked for
// seconds. A profile that asks for the tone notch takes a sync up to here (no false one in a minute of noise)
#define Q_MAX_TONE	160
#define LVL_NOM		(LINE_LVL * 256)
#define LVL_MAX		(LVL_NOM * 3 / 2)
#define LVL_MIN_KNOWN	(LVL_NOM * 7 / 12)	// as the framer's limits
#define LVL_MIN_TRACKED	(LVL_NOM / 4)		// the tracked level sits low after noise: the fit corrects it
#define OFF_MAX		(LINE_LVL * 3 / 2 * 256)	// half the outer level
#define TRACK_SHIFT_MIN	4
#define TRACK_SHIFT_MAX	10
#define HOLE_US		2000			// input time off by more: samples were lost
#define GAIN_MAX	(1u << 20)		// 16 line units per summed count
// A slope tap: the leak's range (the sum stays in 32 bits: 2^16 x 2^LEAK_MAX), the offset average ahead of the
// integrator (2^10 samples: an offset left in is multiplied by up to 2^leak; from an open its window starts at 2^4
// and doubles every 256 samples, so a signal from the first sample is not lost to a 1 s settling), the baseline's
// time constant (2^BASE_SHIFT symbols: fast against the leak's, about 30 symbols at 4800 a second and 20 Hz, and
// against the slow wander noise leaves after the integrator; 4 slices better than 8 in tests/host/airTapTest.c) and
// its limit (a level and a half). A symbol past the outer level by half a level or more moves the baseline by half
// its distance (BASE_OVER_SHIFT): nothing is sent there, so the distance is the baseline's, where an inner symbol's
// may be a wrong decision. A baseline a whole level off slices every inner symbol one level wrong with no distance to
// pull it back; only the outer symbols' overshoot does, and at a quarter of it the inner ones held it there for
// dozens of symbols on a slope tap's recordings
#define LEAK_MIN	3
#define LEAK_MAX	14
#define SLOPE_DC_SHIFT	10
#define SLOPE_DC_SHIFT_MIN 4
#define BASE_SHIFT	2
#define BASE_OVER_SHIFT	1
#define BASE_OVER	(AIR_SOFT_OUTER * 7 / 6)
#define BASE_MAX	((AIR_SOFT_OUTER / 2) * 16)
// A slope tap's symbols are sliced mostly (TWO_MIX sixteenths) from both halves of the integral: the sum up to the
// symbol (its leak's corner moved up to a 64th of the symbol rate) and, less, the sum from it to TWO_K symbols ahead
// (the line holds them), averaged. The noise the integrator lifts below that corner comes from two independent halves
// and the corner takes it, while the signal's low end, which a one-sided corner that high would take with it, adds
// up. The rest is the line's one-sided sum, as the sync fit sees it: it keeps more of the signal's low end, and its
// share holds a symbol whose look-ahead runs past the signal's end. On a slope tap's captures (most of the noise left
// under 200 Hz) the mix halves the symbol errors; with the noise flat in deviation (tests/host/airTapTest.c) it
// changes little either way, where the halves alone lose a little. two_q: the corner's decay a symbol, q^j
// (q = e^(-2 pi / 64)) x 2^14
#define TWO_K		26
static const int16_t two_q[TWO_K] = {
	16384, 14852, 13463, 12204, 11063, 10029, 9091, 8241, 7470, 6772, 6138, 5564, 5044,
	4572, 4145, 3757, 3406, 3087, 2799, 2537, 2300, 2085, 1890, 1713, 1553, 1408,
};
_Static_assert(TWO_K * SPS <= EMIT_AT, "the symbols ahead are in the line when one leaves");
#define TWO_Q		14852
#define TWO_MIX		12
// The gate (filtered, below): the steps of four levels or more between a pattern's neighboring symbols, as bits.
// A fit with two of them missing (a step the wrong way, or none) is over Q_MAX whatever the rest does: the two cost
// 10.7 levels squared at least, 256 x 10.7 / 24 symbols = 113. So a pattern is fitted only with one missing at most.
// Under Q_MAX_TONE such a fit could pass: there the gate is the stricter of the two
// (of the 16 newest steps: what the state has room for; random samples pass a pattern with 8 large steps one time
// in 28, one with 11 one time in 170)

#if AIR_SOFTMODEM_NXDN_RX
#define NXDN_TAPS	AIR_SOFTMODEM_NXDN_TAPS
// NXDN's receive filter at five samples a symbol, Q14, summing to 16384 (a held level passes as it is). TS 1-A 3.5 gives
// root raised cosine 0.2 times the inverse of the transmit shaper; these taps are the least squares fit, over 31
// taps, of that pair's aim: the transmit pulse (3.4) through them crosses zero at every other symbol. With 3.4's pulse
// the symbols keep 0.5 % rms of their neighbors, against 11 % through the 3-sample integrate and dump, and the noise
// bandwidth is 0.9 dB narrower. Symmetric, so the history can be read either way
static const int16_t nxdn_rx[NXDN_TAPS] = {
	-513, -118, 307, 578, 576, 277, -223, -746, -1073, -1019, -491, 465, 1664, 2831, 3680, 3994,
	3680, 2831, 1664, 465, -491, -1019, -1073, -746, -223, 277, 576, 578, 307, -118, -513,
};

// The filter over the history, the newest sample at at: Q14 back to the input's units
SM_HOT static int32_t nxdn_filter(const int16_t *x, unsigned at)
{
	int32_t acc = 0;
	unsigned k = 0;

	for (unsigned i = at + 1; i < NXDN_TAPS; i++)
		acc += nxdn_rx[k++] * x[i];
	for (unsigned i = 0; i <= at; i++)
		acc += nxdn_rx[k++] * x[i];
	return (acc + (1 << 13)) >> 14;
}
#endif

// The interpolator: a windowed sinc low-pass at 0.45 of the input rate, 12 phases x 8 taps, each phase summing to
// 16384. Row p, tap t weighs the input sample t back from the newest; the output sits (47.5 - p) / 12 samples back
static const int16_t interp[PHASES][TAPS] = {
	{      0,    105,   -630,   1791,  14707,    735,   -394,     70 },
	{     -1,    143,   -884,   3021,  14382,   -130,   -189,     42 },
	{     -2,    182,  -1141,   4393,  13753,   -797,    -24,     20 },
	{     -4,    216,  -1376,   5867,  12843,  -1268,    101,      5 },
	{     -7,    240,  -1565,   7393,  11699,  -1557,    185,     -4 },
	{     -8,    248,  -1678,   8914,  10369,  -1685,    232,     -8 },
	{     -8,    232,  -1685,  10369,   8914,  -1678,    248,     -8 },
	{     -4,    185,  -1557,  11699,   7393,  -1565,    240,     -7 },
	{      5,    101,  -1268,  12843,   5867,  -1376,    216,     -4 },
	{     20,    -24,   -797,  13753,   4393,  -1141,    182,     -2 },
	{     42,   -189,   -130,  14382,   3021,   -884,    143,     -1 },
	{     70,   -394,    735,  14707,   1791,   -630,    105,      0 },
};

static uint32_t gcd32(uint32_t a, uint32_t b)
{
	while (b) {
		uint32_t t = a % b;

		a = b;
		b = t;
	}
	return a;
}

// The longest run between two syncs the profile sends, any length (0: none recurs)
static uint16_t sync_spacing(const air_profile_t *p)
{
	return p->sync_any_syms ? p->sync_any_syms : p->sync_every_syms;
}

static bool rate_ok(const air_profile_t *p, uint32_t rate_hz, uint16_t *step, uint16_t *den)
{
	uint32_t out = (uint32_t)p->sym_rate * SPS, g;

	// Below 8 kHz a 4800 symbol/s signal does not fit, nor one whose symbol rate is past three quarters of the rate
	// (6000 symbols/s at 8 kHz: a band to about 3.6 kHz, under the 4 kHz Nyquist frequency); above twice the filtered
	// rate the interpolator (which does not filter for the lower rate) would fold noise in
	if (!p->sym_rate || rate_hz < 8000 || rate_hz > 2 * out || rate_hz > 48000 || rate_hz < (uint32_t)p->sym_rate * 4 / 3)
		return false;
	g = gcd32(rate_hz, out);
	if (rate_hz / g + out / g > 0xFFFF)
		return false;
	*step = (uint16_t)(rate_hz / g);
	*den = (uint16_t)(out / g);
	return true;
}

uint8_t air_softmodem_leak(uint32_t rate_hz, uint16_t slope_hz, uint16_t *corner_hz)
{
	// The leak of 1 / 2^k a sample puts the corner at rate / (2 pi 2^k): 2^k nearest rate / (2 pi slope), by ratio
	uint64_t t1000;			// rate / (2 pi slope), x 1000 (once per open: no per-sample cost)
	uint8_t k = 0;

	if (!slope_hz || !rate_hz)
		return 0;
	t1000 = (uint64_t)rate_hz * 1000000u / (6283u * (uint32_t)slope_hz);
	while (k < LEAK_MAX && ((uint64_t)1000u << (k + 1)) * 1000u <= t1000 * 1414u)
		k++;
	if (k < LEAK_MIN)
		return 0;
	if (corner_hz)
		*corner_hz = (uint16_t)(((uint64_t)rate_hz * 1000u) / ((uint64_t)6283u << k));
	return k;
}

// The undo's sum (|x| < 2^16, leak up to LEAK_MAX) is shifted down HP_SHIFT bits before its gain (x 4096): the
// product stays in 32 bits for a gain under 2^(31 - 16 - LEAK_MAX + HP_SHIFT) = 2^9: a corner up to 2 % of the rate
#define HP_SHIFT	8
#define HP_GAIN_MAX	511
// Unlocked, the undo's sum leaks this many bits faster: what it makes of the noise ahead of a call would otherwise
// still sit on the call's first frame
#define HP_SEARCH_FASTER	3

// The undo's gain for corner hp_hz at rate_hz, 2 pi hp_hz / rate x 4096; 0: out of range
static uint32_t hp_gain(uint32_t rate_hz, uint16_t hp_hz)
{
	uint32_t g;

	if (hp_hz <= AIR_SOFTMODEM_HP_UNDO_HZ || !rate_hz)
		return 0;
	g = (uint32_t)(((uint64_t)hp_hz * 6283u * 4096u / 1000u + rate_hz / 2) / rate_hz);
	return g > HP_GAIN_MAX ? 0 : g;
}

// An equalizer table the per-sample sum takes: its taps' magnitudes sum to under 2^16 (4.0 in Q14), so the sum over
// 16-bit samples stays in 32 bits
static bool eq_ok(const int16_t *taps, uint8_t n, uint8_t at)
{
	uint32_t sum = 0;

	if (!n || n > AIR_SOFTMODEM_EQ_MAX || at >= n)
		return false;
	for (uint8_t k = 0; k < n; k++)
		sum += (uint32_t)(taps[k] < 0 ? -taps[k] : taps[k]);
	return sum < 65536u;
}

bool air_softmodem_rx_hp(air_softmodem_t *m, uint16_t hp_hz)
{
	uint32_t g;
	uint8_t leak;

	if (!hp_hz) {
		m->hp_leak = 0;
		return true;
	}
	if (m->leak)
		return false;
	leak = air_softmodem_leak(m->rate_hz, AIR_SOFTMODEM_HP_UNDO_HZ, NULL);
	g = hp_gain(m->rate_hz, hp_hz);
	if (leak < LEAK_MIN + HP_SEARCH_FASTER || !g)
		return false;
	m->hp_leak = leak;
	m->hp_gain = (uint16_t)g;
	m->slope_shift = SLOPE_DC_SHIFT_MIN;	// the offset comes off first: the sum would multiply it
	return true;
}

#if CONFIG_AIR_RX_ADAPT
#include "p25_rx_profiles.h"
static const int16_t *board_rx_eq;
static uint8_t board_rx_eq_n, board_rx_eq_at;
#endif

bool air_softmodem_rx_eq(air_softmodem_t *m, const int16_t *taps, uint8_t n, uint8_t at)
{
#if CONFIG_AIR_RX_ADAPT
	if (!taps || eq_ok(taps, n, at)) {
		board_rx_eq = taps;
		board_rx_eq_n = taps ? n : 0;
		board_rx_eq_at = taps ? at : 0;
	}
#endif
	if (!taps) {
		m->eq = NULL;
		return true;
	}
	if (!eq_ok(taps, n, at))
		return false;
	memset(m->eq_in, 0, sizeof m->eq_in);
	m->eq = taps;
	m->eq_n = n;
	m->eq_at = at;
	m->eq_pos = 0;
	return true;
}

bool air_softmodem_rx_path(air_softmodem_t *m, const hal_baseband_t *bb)
{
	return air_softmodem_rx_hp(m, bb->rx_hp_hz) && air_softmodem_rx_eq(m, bb->rx_eq, bb->rx_eq_n, bb->rx_eq_at);
}

#if CONFIG_AIR_RX_ADAPT
// One active adaptive session, as for lent and adapt_view. Keep its 20-byte EQ outside
// the fixed slot-engine overlay when the profile needs no tone or DCS workspace.
static air_eq_t session_eq;
static uint16_t session_eq_mode;
static uint8_t session_train_left;
static bool session_train_good;
static int32_t session_dc;	// estimated residual offset, soft units x 256
static int32_t session_phase_q8;	// 1/16 sample units x 256, bounded timing correction
static int32_t session_level_q12 = 4096;
// TEST42: one active Phase I control session. Keep the FIR and sync-fit state
// outside the board's fixed soft-modem overlay.
#define CC_FIR_TAPS 21u
static int16_t cc_fir_line[2 * CC_FIR_TAPS];
static unsigned cc_fir_at;
static uint8_t cc_fir_active;
static int16_t cc_ridge[4] = {0, 4096, 0, 0};
static const int16_t cc_fir_coef[11] = {
	42, 42, 0, -141, -344, -397, 0, 992, 2369, 3590, 4078
};

static void cc_reset(void)
{
	memset(cc_fir_line, 0, sizeof cc_fir_line);
	cc_fir_at = 0;
	cc_ridge[0] = cc_ridge[2] = cc_ridge[3] = 0;
	cc_ridge[1] = 4096;
}

static int32_t cc_filter_sample(int16_t value)
{
	unsigned at = cc_fir_at;
	cc_fir_line[at] = cc_fir_line[at + CC_FIR_TAPS] = value;
	cc_fir_at = (at + 1u == CC_FIR_TAPS) ? 0u : at + 1u;
	const int16_t *line = &cc_fir_line[at + 1u];
	int32_t sum = cc_fir_coef[10] * (int32_t)line[10];
	for (unsigned i = 0; i < 10; i++)
		sum += cc_fir_coef[i] * ((int32_t)line[i] + line[20u - i]);
	// The existing gain calculator expects a five-sample sum.
	return (sum >> 14) * SPS;
}
static void eq_reset(air_eq_t *a);
static bool eq_only(const air_softmodem_t *m)
{
	return !m->ad && m->p && m->p->rx_opts == AIR_RX_EQ && !(RFOUNDRY_SLOPE_TAP && m->leak);
}
static void adapt_open(air_softmodem_t *m);
static void adapt_reset(air_softmodem_adapt_t *a, bool tone);
static void dcs_reset(air_softmodem_adapt_t *a);
static void dcs_unlock(air_softmodem_adapt_t *a);
#endif

uint32_t air_softmodem_rx_fit(const air_profile_t *p, const hal_baseband_t *bb)
{
	uint16_t step, den, lo;
	uint32_t below;

	if (!bb || !bb->rx_start || !bb->rx_read || bb->rx_channels != 1)
		return 0;		// a split band (two channels) is not written
	if (p->levels != 2 && p->levels != 4)
		return 0;
	if (!rate_ok(p, bb->rx_rate_hz, &step, &den))
		return 0;
	// The band: up to a little past half the symbol rate (H-DQPSK decodes from about 0.52 of it on air), and down to
	// where a run of one level still holds (four levels have no room for a sagging baseline)
	if (bb->rx_hi_hz < (uint32_t)p->sym_rate * (p->shape == AIR_SHAPE_HDQPSK ? 31u : 33u) / 60)
		return 0;
	lo = bb->rx_lo_hz;
	below = p->levels == 4 ? 100 : 20;
	if (bb->rx_hp_hz && (bb->rx_slope_hz || !hp_gain(bb->rx_rate_hz, bb->rx_hp_hz)))
		return 0;	// as air_softmodem_rx_hp refuses
	if (bb->rx_eq && !eq_ok(bb->rx_eq, bb->rx_eq_n, bb->rx_eq_at))
		return 0;	// as air_softmodem_rx_eq refuses
	if (bb->rx_slope_hz) {
		if (!RFOUNDRY_SLOPE_TAP)
			return 0;	// no board in this build has one (hal_traits.h)
		// A slope tap is flat after the integrator down to the leak's corner or the tap's own, whichever is higher.
		// The decision-directed baseline takes back what that high-pass leaves between syncs, so a 4-level profile
		// needs the band down to a fiftieth of the symbol rate, not a hundredth (tests/host/airTapTest.c)
		uint16_t corner = 0;

		if (!air_softmodem_leak(bb->rx_rate_hz, bb->rx_slope_hz, &corner))
			return 0;
		if (corner > lo)
			lo = corner;
		if (p->levels == 4)
			below = 50;
	}
	if (lo > p->sym_rate / below)
		return 0;
	return AIR_FIT_RX | AIR_FIT_SOFT;
}

void air_softmodem_rx_reset(air_softmodem_t *m)
{
	memset(m->in, 0, sizeof m->in);
	memset(m->eq_in, 0, sizeof m->eq_in);
	memset(m->sum, 0, sizeof m->sum);
	m->acc = 0;
	m->in_at = m->sum_at = 0;
	m->pos = 0;
	m->ph = 0;
	m->ph_r = 0;
	m->line_at = m->line_n = 0;
	memset(m->steps, 0, sizeof m->steps);
	m->phase = 0;
	m->fitted = false;
	m->track_shift = TRACK_SHIFT_MIN + (m->rate_hz >= 24000u ? 2u : m->rate_hz >= 16000u ? 1u : 0u);
	m->track_n = 1u << m->track_shift;
	m->locked = false;
	m->running = false;
	m->cand_q = m->cand_prev_q = m->last_q = Q_NONE;
	m->hold = 0;
	m->due = EMIT_AT - 1;
	m->sub = 0;
	m->scale = (uint16_t)((AIR_SOFT_OUTER / 3) * 256 / LINE_LVL);
	m->off = 0;
	m->since_sync = 0xFFFF;
	m->sync_wait = 0;
	m->gap = true;
	m->n = 0;
	m->integ = 0;
	m->base = 0;
	m->two_past = 0;
#if CONFIG_AIR_RX_ADAPT
	if (eq_only(m)) {
		eq_reset(&session_eq);
		cc_reset();
		session_train_left = 0;
		session_train_good = false;
		session_dc = 0;
		session_phase_q8 = 0;
		session_level_q12 = 4096;
	} else if (m->ad) {
		adapt_reset(m->ad, false);	// the tone is the channel's, not the signal's: it stays
		dcs_unlock(m->ad);		// the word's place moved with the samples: none off until it reads
	}
#endif
}

bool air_softmodem_rx_open(air_softmodem_t *m, const air_profile_t *p, uint32_t rate_hz, uint16_t counts_per_khz,
			   uint16_t slope_hz, air_softmodem_out_t out, void *ctx)
{
	uint16_t step, den;
	// Without the trait (hal_traits.h) a slope tap is refused, and none of its code is built
	uint8_t leak = RFOUNDRY_SLOPE_TAP ? air_softmodem_leak(rate_hz, slope_hz, NULL) : 0;

	if ((p->levels != 2 && p->levels != 4) || !rate_ok(p, rate_hz, &step, &den) || (slope_hz && !leak))
		return false;
	memset(m, 0, sizeof *m);
	m->p = p;
	m->out = out;
	m->ctx = ctx;
	m->rate_hz = (uint16_t)rate_hz;
	m->step = step;
	m->den = den;
	// The integrate and dump over a symbol is the receive filter the C4FM pulse is made for, and close to a matched
	// one for a 2-level square pulse. For a differential phase pulse it sums the frequency over the symbol, which is
	// the symbol's phase step. A root raised cosine or Gaussian pulse gets a shorter one: it only smooths
	m->box = (p->shape == AIR_SHAPE_C4FM || p->shape == AIR_SHAPE_NRZ || p->shape == AIR_SHAPE_HDQPSK) ? SPS : 3;
#if AIR_SOFTMODEM_NXDN_RX
	// NXDN's pulse gets its own filter, which gives the level itself
	m->fir = p->shape == AIR_SHAPE_RRC && p->shape_param == 20 && p->shaper;
	if (m->fir)
		m->box = 1;
#endif
	if (leak) {
		m->leak = leak;
		m->slope_shift = SLOPE_DC_SHIFT_MIN;	// the tap's offset is learned once a session: a hole keeps it
		counts_per_khz = 0;	// the integrator's gain is not the tap's: the level is tracked
	}
	m->gain_known = counts_per_khz != 0;
	if (m->gain_known) {
		// The outer symbol (dev_outer_hz) to 3 x LINE_LVL, after the sum over box samples
		uint64_t outer = (uint64_t)p->dev_outer_hz * counts_per_khz;	// counts x 1000

		if (!outer)
			return false;
		outer = ((uint64_t)(3 * LINE_LVL) * 65536u * 1000u) / (outer * m->box);
		m->gain = outer > GAIN_MAX ? GAIN_MAX : (uint32_t)outer;
	} else {
		m->gain = 65536u / m->box;
		m->env = m->env_fast = 3 * LINE_LVL * 1024;
	}
	for (uint8_t i = 0; i < p->nsyncs && i < AIR_SYNCS_MAX; i++) {
		const air_sync_t *s = &p->sync[i];
		int16_t s1 = 0, s2 = 0;

		if (s->nsyms < 8 || s->nsyms > AIR_SYNC_SYMS_MAX)
			continue;
		for (uint8_t k = 0; k < s->nsyms; k++) {
			int8_t e = air_sym_level(air_sym_get(s->syms, k));

			s1 = (int16_t)(s1 + e);
			s2 = (int16_t)(s2 + e * e);
		}
		if (s->nsyms * s2 - s1 * s1 <= 0)
			continue;	// one level only: nothing to fit
		m->valid |= (uint8_t)(1u << i);
		// The gate's bits: bit j is the step from the symbol j + 1 back to the symbol j back
		for (unsigned j = 0; j + 1 < s->nsyms && j < 16; j++) {
			int d = air_sym_level(air_sym_get(s->syms, (uint16_t)(s->nsyms - 1 - j)))
				- air_sym_level(air_sym_get(s->syms, (uint16_t)(s->nsyms - 2 - j)));

			if (d >= 4)
				m->gate_up[i] |= (uint16_t)(1u << j);
			if (d >= 4 || d <= -4)
				m->gate_mask[i] |= (uint16_t)(1u << j);
		}
	}
#if CONFIG_AIR_RX_ADAPT
	adapt_open(m);
#endif
	air_softmodem_rx_reset(m);
	return true;
}

#if CONFIG_AIR_RX_ADAPT
// â”€â”€ The adaptive receive options (air-interface.md 6.3): only for a profile that asks, in memory its engine lends â”€â”€
#define EQ_ONE		16384				// a tap of 1
#define EQ_MID		(AIR_ADAPT_EQ_TAPS / 2)
#define EQ_MU_SHIFT	6				// the step: 2^-6 of the normalized error
#define FRESH_SLACK	(2 * AIR_SYNC_SYMS_MAX)
#define TONE_UNPICKED	0xFF
#define TONE_BLOCK	6				// frames per tone block: 1.7 Hz bins on a 100 ms frame (neighbors 2.9 Hz apart)
#define TONE_RATIO	10				// a tone's power over the mean of the others' (its neighbors left out)
#define TONE_SURE	30				// ... so far over it that one block is enough
// ... and strong enough to matter: its amplitude in the slicing error at least this, in soft units (a level is
// AIR_SOFT_OUTER / 3, 32). On a clean signal the error is nearly nothing, and what little structure it keeps can
// stand 10 times over the other tones' mean: simulated without a tone the strongest bin peaked at 0.6 soft units and
// 9.4 times the rest; a tone at 0.2 of a level shows at 4.5 to 6.5, and one weaker than 2 costs no symbol. A 199.5 Hz
// tone picked so on a hotspot's clean signal, which sends none, notched it for good and broke the receive (#999)
#define TONE_AMP_MIN	2
// A pick is confirmed, and stays until the signal is forgotten, when a block after it has an error at most this many
// tenths of the block's that picked it (the mean square, per symbol). A line that isn't the tone takes nothing away,
// and a pick not confirmed is still corrected as below
#define TONE_GAIN_10	7
#define NOTCH_Q		20
#define Q30		(1LL << 30)

// The tones searched are the radio's standard CTCSS list (core/radio/tones.h: Hz x 10, ascending)
_Static_assert(AIR_ADAPT_TONES == TONES_CTCSS_COUNT, "the tone search's filters, one per standard tone");

static air_softmodem_adapt_t *lent;
volatile uint8_t air_softmodem_adapt_off;
volatile uint16_t air_softmodem_eq_experiment;
volatile uint8_t air_softmodem_eq_profile;

#if CONFIG_DIAG
#define TRACE_FAST_SLOTS 4u
#if defined(__csky__) && !CONFIG_NEARBY
#define TRACE_EXTRA_SLOTS 18u // TEST56: use modem SRAM released by the nearby feature
#else
#define TRACE_EXTRA_SLOTS 6u
#endif
#define TRACE_SLOTS (TRACE_FAST_SLOTS + TRACE_EXTRA_SLOTS)
#define TRACE_PAYLOAD 256u
typedef struct {
	uint32_t seq, us, hz;
	uint16_t n, len;
	int16_t sync_at;
	uint8_t kind, flags, shift, sync_id;
	uint8_t payload[TRACE_PAYLOAD];
} trace_record_t;
static trace_record_t trace_ring[TRACE_FAST_SLOTS];
static trace_record_t trace_extra[TRACE_EXTRA_SLOTS] RFOUNDRY_COLD_RAM;

static trace_record_t *trace_slot(uint32_t sequence)
{
	uint32_t at = sequence % TRACE_SLOTS;
	return at < TRACE_FAST_SLOTS ? &trace_ring[at] : &trace_extra[at - TRACE_FAST_SLOTS];
}
static volatile uint32_t trace_head, trace_tail, trace_seq, trace_dropped, trace_hz;
static volatile uint8_t trace_mode;
static uint8_t trace_decimate;

void air_trace_start(uint8_t mode)
{
	trace_mode = 0;
	trace_tail = trace_head;
	trace_decimate = 0;
	trace_mode = mode;
}
void air_trace_stop(void) { trace_mode = 0; }
void air_trace_frequency(uint32_t hz) { trace_hz = hz; }

static trace_record_t *trace_reserve(uint8_t kind, uint16_t n, uint32_t us)
{
	uint32_t h = trace_head;
	uint32_t seq = ++trace_seq;
	__atomic_thread_fence(__ATOMIC_ACQUIRE);
	if (h - trace_tail >= TRACE_SLOTS) {
		trace_dropped++;
		return NULL;
	}
	trace_record_t *q = trace_slot(h);
	q->seq = seq;
	q->us = us;
	q->hz = trace_hz;
	q->n = n;
	q->kind = kind;
	q->flags = q->shift = q->sync_id = 0;
	q->sync_at = -1;
	return q;
}
static void trace_commit(void)
{
	__atomic_thread_fence(__ATOMIC_RELEASE);
	trace_head++;
}
// Mode 10 has only the speaker callback as producer. Keep serial I/O out of that task.
void air_trace_speaker(const int16_t *samples, uint16_t n, uint32_t ms, uint32_t call)
{
    if (trace_mode != 10u || call == 0)
        return;
    for (unsigned offset = 0; offset < n; offset += TRACE_PAYLOAD / 2u) {
        unsigned count = n - offset;
        if (count > TRACE_PAYLOAD / 2u)
            count = TRACE_PAYLOAD / 2u;
        trace_record_t *q = trace_reserve(3, (uint16_t)count, ms * 1000u + offset * 125u);
        if (!q)
            continue;
        q->sync_at = (int16_t)call;
        q->shift = (uint8_t)(call >> 16);
        q->sync_id = (uint8_t)(call >> 24);
        q->flags = 8u;
        q->len = (uint16_t)(count * 2u);
        memcpy(q->payload, samples + offset, q->len);
        trace_commit();
    }
}

void air_trace_raw(const int16_t *samples, uint16_t n, uint32_t us, bool gap, uint32_t rate_hz)
{
	uint8_t mode = trace_mode;
	if ((mode != 1u && mode != 3u && (mode < 5u || mode > 9u)) || n > TRACE_PAYLOAD)
		return;
    // Exact signed little-endian samples, split to preserve the existing bounded ring footprint.
    if (mode == 8u || mode == 9u) {
        uint8_t shift12 = 0;
        if (mode == 9u) {
            uint32_t peak = 0;
            for (unsigned i = 0; i < n; i++) {
                int32_t v = samples[i];
                uint32_t mag = (uint32_t)(v < 0 ? -v : v);
                if (mag > peak) peak = mag;
            }
            while ((peak >> shift12) > 2047u) shift12++;
        }
        for (unsigned start = 0; start < n; start += TRACE_PAYLOAD / 2u) {
            unsigned count = n - start;
            if (count > TRACE_PAYLOAD / 2u) count = TRACE_PAYLOAD / 2u;
            trace_record_t *raw = trace_reserve(1, (uint16_t)count, us + (uint32_t)start * 1000000u / rate_hz);
            if (!raw) continue;
            raw->flags = (mode == 8u ? 8u : 4u) | (gap && !start ? 1u : 0u) | (rate_hz == 24000u ? 0x20u : rate_hz == 16000u ? 0x10u : 0u);
            if (mode == 8u) {
                raw->len = (uint16_t)(2u * count);
                for (unsigned i = 0; i < count; i++) {
                    uint16_t v = (uint16_t)samples[start + i];
                    raw->payload[2u*i] = (uint8_t)v;
                    raw->payload[2u*i+1u] = (uint8_t)(v >> 8);
                }
            } else {
                uint32_t packed = 0;
                unsigned held = 0, out = 0;
                raw->shift = shift12;
                for (unsigned i = 0; i < count; i++) {
                    packed |= ((uint32_t)(samples[start + i] >> shift12) & 0xfffu) << held;
                    held += 12u;
                    while (held >= 8u) {
                        raw->payload[out++] = (uint8_t)packed;
                        packed >>= 8;
                        held -= 8u;
                    }
                }
                if (held) raw->payload[out++] = (uint8_t)packed;
                raw->len = (uint16_t)out;
            }
            trace_commit();
        }
        return;
    }
	trace_record_t *q = trace_reserve(1, n, us);
	if (!q)
		return;
	// Block-floating signed samples. Compact modes preserve 6, 5 or 4 bits per actual sample.
	unsigned bits = mode >= 5u ? 11u - mode : 8u;
	uint32_t peak = 0;
	for (unsigned i = 0; i < n; i++) {
		int32_t x = samples[i];
		uint32_t mag = (uint32_t)(x < 0 ? -x : x);
		if (mag > peak) peak = mag;
	}
	uint8_t shift = 0;
	while ((peak >> shift) > ((1u << (bits - 1u)) - 1u)) shift++;
	q->shift = shift;
	q->flags = (uint8_t)(gap ? 1u : 0u) | (rate_hz == 24000u ? 0x20u : rate_hz == 16000u ? 0x10u : 0u);
	if (bits == 8u) {
		q->len = n;
		for (unsigned i = 0; i < n; i++)
			q->payload[i] = (uint8_t)(int8_t)(samples[i] >> shift);
	} else {
		q->flags |= (uint8_t)((7u - bits) << 6);
		uint32_t packed = 0, mask = (1u << bits) - 1u;
		unsigned held = 0, out = 0;
		for (unsigned i = 0; i < n; i++) {
			packed |= ((uint32_t)(samples[i] >> shift) & mask) << held;
			held += bits;
			if (held >= 8u) {
				q->payload[out++] = (uint8_t)packed;
				packed >>= 8;
				held -= 8u;
			}
		}
		if (held)
			q->payload[out++] = (uint8_t)packed;
		q->len = (uint16_t)out;
	}
	trace_commit();
}
void air_trace_symbols(const air_chunk_t *c)
{
	if (trace_mode != 2u && trace_mode != 3u)
		return;
	// In combined mode preserve sparse timestamped symbols; full symbol capture is a separate mode.
	if (trace_mode == 3 && (++trace_decimate & 7u))
		return;
	uint16_t hard = (c->nsyms + 3u) / 4u;
	uint16_t len = hard + (c->soft ? c->nsyms : 0u);
	if (len > TRACE_PAYLOAD || !c->hard)
		return;
	trace_record_t *q = trace_reserve(2, c->nsyms, c->t_us);
	if (!q)
		return;
	q->flags = c->flags;
	q->sync_at = c->sync_at;
	q->sync_id = c->sync_id;
	q->len = len;
	memcpy(q->payload, c->hard, hard);
	if (c->soft) memcpy(q->payload + hard, c->soft, c->nsyms);
	trace_commit();
}
size_t air_trace_read(uint8_t *out, size_t cap)
{
	if (cap < 4u)
		return 0;
	uint32_t dropped = trace_dropped;
	memcpy(out, &dropped, 4u);
	size_t used = 4;
	for (;;) {
		uint32_t t = trace_tail;
		__atomic_thread_fence(__ATOMIC_ACQUIRE);
		if (t == trace_head)
			break;
		const trace_record_t *q = trace_slot(t);
		const size_t hdr = offsetof(trace_record_t, payload);
		size_t bytes = hdr + q->len;
		if (used + bytes > cap)
			break;
		memcpy(out + used, q, bytes);
		used += bytes;
		__atomic_thread_fence(__ATOMIC_RELEASE);
		trace_tail = t + 1u;
	}
	return used;
}

#endif // CONFIG_DIAG

static air_softmodem_adapt_view_t adapt_view;

// The cosine of t radians x 2^30, |t| up to a quarter turn, x 2^30
static int64_t cos_rad(int64_t t)
{
	int64_t t2 = (t * t) >> 30, c;		// x^2 <= (pi/2)^2 x 2^30

	// Horner: 1 - x^2/2 (1 - x^2/12 (1 - x^2/30 (1 - x^2/56))). Each factor stays below 2^30, so no product
	// passes 2^62 (x^4 times x^2 on its own would overflow near a quarter turn)
	c = Q30 - t2 / 56;
	c = Q30 - ((t2 * c) >> 30) / 30;
	c = Q30 - ((t2 * c) >> 30) / 12;
	return Q30 - ((t2 * c) >> 30) / 2;
}

// cos of a phase in 1/65536 turn, x 2^30: folded to the first quarter, then the series to x^8 (2.5e-5 off at most),
// so no floating point and no library cosine are built in
static int64_t cos_turn(uint32_t ph)
{
	int64_t t;
	int sign = 1;

	ph &= 0xFFFFu;
	if (ph > 32768u)
		ph = 65536u - ph;
	if (ph > 16384u) {
		ph = 32768u - ph;
		sign = -1;
	}
	t = (int64_t)ph * 102944;		// radians x 2^30: 2 pi x 2^30 / 65536
	return sign * cos_rad(t);
}

// A frequency in Hz x 10 at a rate as a phase step in 1/65536 turn
static uint32_t turn_of(uint32_t dhz, uint32_t rate, uint32_t times)
{
	return (uint32_t)(((uint64_t)dhz * times * 65536u) / (10u * rate));
}

void air_softmodem_lend(air_softmodem_adapt_t *a)
{
	lent = a;
	if (!a)
		adapt_view.opts = 0;	// the session closed: nothing runs
}

void air_softmodem_adapt_get(air_softmodem_adapt_view_t *out)
{
	*out = adapt_view;
	// What an option found last isn't in use while the option doesn't run
	if (!(out->opts & AIR_RX_TONE))
		out->tone_dhz = 0;
	if (!(out->opts & AIR_RX_DCS))
		out->dcs_code = out->dcs_amp = 0;
}

// No sync for this long: the tone and the DCS code the last signal had are forgotten. A repeater's tone goes with its
// carrier, and one picked wrongly would otherwise stay notched for the whole session, as long as the radio is on the
// channel; a search over again costs the next call its first second or so. Longer than a lost sync or two in a call
#define ADAPT_FORGET_S	2

static void eq_reset(air_eq_t *a)
{
	memset(a->eq_w, 0, sizeof a->eq_w);
	a->eq_w[EQ_MID] = EQ_ONE;
	memset(a->eq_past, 0, sizeof a->eq_past);
	adapt_view.eq_center = EQ_ONE;
}

// The equalizer a pass-through: a new lock owes nothing to the last signal's channel. The tone search and the notch
// (tone) only when the session opens: the tone a repeater sends belongs to the channel and outlasts every lock, and
// a strong one costs locks itself, so a search that started over at each never reached its second block, and the
// notch that would have kept the lock went with it
static void adapt_reset(air_softmodem_adapt_t *a, bool tone)
{
	eq_reset(&a->eq);
	// The frame before is lost either way (the place in the frame may have moved): nothing is compared against it
	// until a frame has passed again. What the tone filters summed and the notch stay
	memset(a->hist, 0xFF, sizeof a->hist);
	a->at = 0;
	a->e_ok = false;
	if (!tone)
		return;
	a->ctx = 0;
	a->e_prev = 0;
	a->e_mean = 0;
	memset(a->s1, 0, sizeof a->s1);
	memset(a->s2, 0, sizeof a->s2);
	a->n = 0;
	a->ci1 = a->ci2 = a->cc1 = a->cc2 = 0;
	a->dn = 0;
	a->cand = a->sel = TONE_UNPICKED;
	a->sel_ok = false;
	a->e2 = a->e2_n = 0;
	a->x1 = a->x2 = a->y1 = a->y2 = 0;
	adapt_view.tone_dhz = 0;
	dcs_reset(a);
}

// The DCS word's lock: the averages stay and follow the word's new place, the lock waits for a word that reads
static void dcs_unlock(air_softmodem_adapt_t *a)
{
	a->dcs_lock = false;
	a->dcs_seen = a->dcs_bad = 0;
	adapt_view.dcs_code = 0;
}

// The DCS word's averages and lock: with the tone
static void dcs_reset(air_softmodem_adapt_t *a)
{
	memset(a->dcs_avg, 0, sizeof a->dcs_avg);
	a->dcs_pos = 0;
	a->dcs_w = 0;
	a->dcs_off = 0;
	memset(a->dcs_shape, 0, sizeof a->dcs_shape);
	a->dcs_words = a->dcs_bad = a->dcs_seen = 0;
	a->dcs_lock = false;
	adapt_view.dcs_code = 0;
	adapt_view.dcs_amp = 0;
}

// At open: the tones' filter coefficients for this symbol rate and frame, from the profile
static void adapt_open(air_softmodem_t *m)
{
	air_softmodem_adapt_t *a = lent;
	uint16_t period = sync_spacing(m->p);

	m->ad = NULL;
	memset(&adapt_view, 0, sizeof adapt_view);
	if (!a || !m->p->rx_opts)
		return;
	memset(a, 0, sizeof *a);
	a->opts = m->p->rx_opts;
	a->period = period <= AIR_ADAPT_PERIOD_MAX ? period : 0;
	if (!a->period)
		a->opts &= (uint8_t)~AIR_RX_TONE;	// no frame to difference against
	if (RFOUNDRY_SLOPE_TAP && m->leak)
		a->opts &= (uint8_t)~AIR_RX_EQ;		// the line holds sums: the symbols ahead can't be read off it
	for (uint8_t k = 0; k < AIR_ADAPT_TONES; k++) {
		int64_t c = cos_turn(turn_of(tones_ctcss[k], m->p->sym_rate, AIR_ADAPT_DECIM));
		int64_t gs = AIR_ADAPT_DECIM * Q30;				// the sum's, |sum of e^-jwn|^2 x 2^30

		for (uint8_t j = 1; j < AIR_ADAPT_DECIM; j++)
			gs += 2 * (AIR_ADAPT_DECIM - j) * cos_turn(turn_of(tones_ctcss[k], m->p->sym_rate, j));
		gs /= AIR_ADAPT_DECIM * AIR_ADAPT_DECIM;			// x 2^30, 1 at DC
		gs = (gs * gs) >> 30;						// the CIC is two such sums
		a->coef[k] = (int16_t)((2 * c + (1 << 17)) >> 18);		// x 4096
		// The CIC's droop toward the high tones is weighed in, so the tones compete on what the signal holds
		a->gain[k] = (uint16_t)(((gs >> 18) + 1) ?: 1);
	}
	// DCS: 134.4 bit/s, 8 bins a bit: bins a sample x 65536
	a->dcs_step = (uint32_t)(((uint64_t)1344u * 8u << 16) / (10u * m->rate_hz));
	adapt_reset(a, true);
	m->ad = a;
	adapt_view.opts = a->opts;
}

// The timing is a sync's, not coasting on an old one
static bool fresh(const air_softmodem_t *m)
{
	return m->since_sync != 0xFFFF && m->since_sync <= (uint32_t)sync_spacing(m->p) + FRESH_SLACK;
}

static int decide(const air_softmodem_t *m, int32_t v)
{
	if (m->p->levels == 2)
		return v >= 0 ? AIR_SOFT_OUTER : -AIR_SOFT_OUTER;
	return v >= 2 * AIR_SOFT_OUTER / 3 ? AIR_SOFT_OUTER : v >= 0 ? AIR_SOFT_OUTER / 3 :
	       v >= -2 * AIR_SOFT_OUTER / 3 ? -AIR_SOFT_OUTER / 3 : -AIR_SOFT_OUTER;
}

// Whether tone k is at half the frequency of tone of (to 1 Hz): of is k's second harmonic
static bool half_of(uint8_t k, uint8_t of)
{
	int d = 2 * (int)tones_ctcss[k] - (int)tones_ctcss[of];

	return d >= -10 && d <= 10;
}

// The tone search's block: the strongest tone, weighted by what the difference does at it, against the rest. A
// tone that wins two blocks is notched, or one block by far (TONE_SURE; on the recordings without a tone no block
// passed 9); a block nothing wins clearly leaves the candidate as it was, so a weak block between two wins (a frame
// lost, the tone's near-harmonic winning one) doesn't start the count over. A pick that
// took the error down stays until the signal is forgotten; the rest of the rules are for one that hasn't yet
static void tone_block(air_softmodem_t *m)
{
	air_softmodem_adapt_t *a = m->ad;
	int64_t p[AIR_ADAPT_TONES], sum = 0;
	uint8_t best = TONE_UNPICKED, harm = TONE_UNPICKED, nsum = 0;
	uint32_t e2;

	for (uint8_t k = 0; k < AIR_ADAPT_TONES; k++) {
		int64_t s1 = a->s1[k], s2 = a->s2[k];
		int64_t pw = s1 * s1 + s2 * s2 - ((a->coef[k] * s1) >> 12) * s2;

		p[k] = a->gain[k] && pw > 0 ? (pw << 12) / a->gain[k] : -1;
		if (p[k] >= 0 && (best == TONE_UNPICKED || p[k] > p[best]))
			best = k;
		a->s1[k] = a->s2[k] = 0;
	}
	adapt_view.tone_blocks++;
	e2 = a->e2_n ? a->e2 / a->e2_n : 0;
	a->e2 = a->e2_n = 0;
	// A right pick leaves the C4FM's own structure in the error (a line near 200 Hz among it), which then stands far
	// over the rest and would take the notch off the tone: 206.5 Hz notched, 199.5 Hz won the next blocks, the tone
	// came back, and so on every second
	if (a->sel != TONE_UNPICKED && !a->sel_ok && e2 && e2 * 10 <= a->e2_pick * TONE_GAIN_10)
		a->sel_ok = true;
	if (best == TONE_UNPICKED || (a->sel != TONE_UNPICKED && a->sel_ok))
		return;
	// A 100 Hz tone is a multiple of the frame rate: each sync's offset takes part of it, and the slicing error shows
	// its second harmonic as strong as itself. A tone at half the winner's, a sixteenth of its power or more, is the tone
	for (uint8_t k = 0; k < best; k++) {
		if (half_of(k, best) && p[k] * 16 >= p[best]) {
			harm = best;	// not one of the others the tone stands over
			best = k;
			break;
		}
	}
	for (uint8_t k = 0; k < AIR_ADAPT_TONES; k++) {
		if (p[k] < 0 || k + 1 == best || k == best || k == best + 1 || k == harm)
			continue;
		sum += p[k];
		nsum++;
	}
	if (!nsum || p[best] * nsum <= TONE_RATIO * sum)
		return;		// a weak block: no vote, the candidate stays
	{
		// The amplitude of a tone over the block's N filter steps is 2 sqrt(p) / N
		int64_t n = (int64_t)TONE_BLOCK * a->period / AIR_ADAPT_DECIM * TONE_AMP_MIN;

		if (4 * p[best] < n * n)
			return;	// too weak to cost a symbol: no vote either
	}
	// Not confirmed, but the notch takes something away (a weak tone): only a stronger line than it wins a vote
	if (a->sel != TONE_UNPICKED && best != a->sel && e2 * 100 <= a->e2_pick * 97 && p[best] <= a->sel_p
	    && !half_of(best, a->sel))
		return;
	if (a->cand != best) {
		// One block is enough for the first pick only, far over the rest and clear of both neighbors: in a first
		// block the tone's power still spreads into theirs, and once a tone is notched its own power is gone, so a
		// neighbor would pass both tests on what the notch leaves
		bool sure = a->sel == TONE_UNPICKED && p[best] * nsum > TONE_SURE * sum;

		for (uint8_t k = 0; sure && k < AIR_ADAPT_TONES; k++)
			sure = k == best || k == harm || p[best] > 4 * p[k];
		if (!sure) {
			a->cand = best;
			return;
		}
	}
	if (best == a->sel)
		return;
	// A neighbor of the tone notched never takes over: what the notch leaves of the right tone shows in the
	// neighbors (a 67.0 Hz tone notched, 69.3 Hz then won blocks at 170 times the rest), and the first pick is kept
	// off a neighbor by the two blocks it needs, or by the four times over each neighbor of a pick in one
	if (a->sel != TONE_UNPICKED && (best + 1 == a->sel || best == a->sel + 1))
		return;
	// The notch: zeros on the unit circle at the tone, poles just inside (Q 20), unity gain at DC
	{
		// The tone in radians a sample x 2^30, exact: a phase step in 1/65536 turn put 69.3 Hz at 69.2 Hz, a
		// twentieth of the notch's width, and the notch then took 26 dB off the tone where it takes 50
		int64_t w = (int64_t)tones_ctcss[best] * 6746518852LL / (10 * (int64_t)m->rate_hz);	// 2 pi x 2^30
		int64_t c = cos_rad(w);
		int64_t r = Q30 - w / (2 * NOTCH_Q);
		int64_t a1 = -((2 * r * c) >> 30), a2 = (r * r) >> 30;
		int64_t g = ((Q30 + a1 + a2) << 30) / (2 * Q30 - 2 * c);

		a->ng = (int32_t)(g >> 16);						// x 2^14
		a->ndc = (int32_t)((2 * Q30 - 2 * c) >> 10);				// x 2^20
		a->nda = (int32_t)((2 * Q30 + a1) >> 10);
		a->ne = (int32_t)((Q30 - a2) >> 10);
		a->x1 = a->x2 = a->y1 = a->y2 = 0;
	}
	a->sel = best;
	a->sel_ok = false;
	a->e2_pick = e2;
	a->sel_p = p[best];
	adapt_view.tone_dhz = tones_ctcss[best];
	adapt_view.tone_picks++;
	// The equalizer learned under the tone (one of 800 Hz deviation makes runs of decisions wrong): its taps are wrong
	// without it, and it doesn't come back from them by itself
	eq_reset(&a->eq);
}

// One symbol into the search. Its slicing error counts only where the neighborhood (this symbol and the two before)
// differs from the same place a frame before: what repeats every frame (the sync, a FICH, a transmission of silence)
// makes a comb at the frame rate, and leaving it out removes the comb at its source, where differencing against the
// frame before would also cancel every tone near a multiple of the frame rate (100.0 Hz is one). The error used is the
// middle symbol's, the one its neighborhood centers on; the slow mean comes off first, so the places left out don't
// make a comb of it. Then a second-order CIC (two sums of AIR_ADAPT_DECIM symbols, one output each AIR_ADAPT_DECIM):
// CTCSS tones stay under 254 Hz, so the filters run at a quarter of the symbol rate (1200 Hz at 4800 symbols/s), 50
// updates every 4 symbols, and what folds onto the tones comes from above 940 Hz, held off by more than 20 dB
_Static_assert(AIR_ADAPT_DECIM == 4, "the CIC's gain out with >> 4: 2 log2(AIR_ADAPT_DECIM)");
RFOUNDRY_HOT_CODE static void tone_symbol(air_softmodem_t *m, int32_t v, bool fresh_timing)
{
	air_softmodem_adapt_t *a = m->ad;
	int dec = decide(m, v);
	int32_t err = v - dec, e = err > 127 ? 127 : err < -127 ? -127 : err, x = 0;
	uint8_t sym = (uint8_t)(dec > 0 ? (dec > AIR_SOFT_OUTER / 2 ? 3 : 2) : (dec < -AIR_SOFT_OUTER / 2 ? 0 : 1));
	uint8_t was = a->hist[a->at];

	a->ctx = (uint8_t)(((a->ctx << 2) | sym) & 0x3F);
	a->hist[a->at] = fresh_timing ? (uint8_t)(a->ctx | 0x40) : 0xFF;
	a->at = (uint16_t)(a->at + 1 == a->period ? 0 : a->at + 1);
	if (fresh_timing) {
		a->e2 += (uint32_t)(e * e);
		a->e2_n++;
	}
	if (fresh_timing && a->e_ok) {
		a->e_mean += a->e_prev - (a->e_mean >> 8);		// x 256, a time constant of 256 symbols
		if (was != 0xFF && was != (uint8_t)(a->ctx | 0x40))
			x = a->e_prev - (a->e_mean >> 8);
	}
	a->e_prev = (int8_t)e;
	a->e_ok = fresh_timing;
	a->ci1 += (uint32_t)x;
	a->ci2 += a->ci1;
	if (++a->dn >= AIR_ADAPT_DECIM) {
		// The integrators wrap; the combs' differences are exact all the same. Out of the CIC's gain (4 x 4) again,
		// |d| <= 254: the filters' sums stay in 32 bits over a block (coef x s1 under 2^31)
		uint32_t c1 = a->ci2 - a->cc1;
		int32_t d = (int32_t)(c1 - a->cc2) >> 4;

		a->cc1 = a->ci2;
		a->cc2 = c1;
		a->dn = 0;
		for (uint8_t k = 0; k < AIR_ADAPT_TONES; k++) {
			int32_t s0 = d + ((a->coef[k] * a->s1[k]) >> 12) - a->s2[k];

			a->s2[k] = a->s1[k];
			a->s1[k] = s0;
		}
	}
	if (++a->n >= TONE_BLOCK * a->period) {
		a->n = 0;
		tone_block(m);
	}
}

// â”€â”€ DCS (AIR_RX_DCS) â”€â”€
// A DCS code is a Golay(23,12) codeword sent over and over at 134.4 bit/s: under the 4FSK, a slow two-level offset
// whose energy spreads over 0 to 150 Hz, which no notch takes, and which the receiver's level and offset tracking
// half follows, so the symbols' error doesn't show it either. It shows in the input samples averaged by their place in
// the word: the word repeats every 171 ms and the 4FSK doesn't, so that average keeps the code's waveform (its level,
// its edges, its sign) and lets the data and the noise go. Once a word, the average's 23 bits are read (each bit's
// 8 bins summed, at the bins' offset that gives the most): the code is cyclic, so any word of a code sent over and
// over is a codeword, whatever its start. A codeword locks, and from then the waveform of the word read (its bits,
// and the shape of a bit from the average) comes off every input sample; three words running that aren't codewords
// end it
#define DCS_AVG_SHIFT	4		// each bin's average: x += (in - x) / 16 a visit (7.4 visits a word at 8 kHz)
#define DCS_WORDS_MIN	4		// words averaged before the first read
#define DCS_BAD_MAX	3
#define DCS_AGREE	2		// words that read the same before a lock is reported and kept
#define DCS_POS_WRAP	((uint32_t)AIR_ADAPT_DCS_BINS << 16)

static bool golay_codeword(uint32_t w, uint32_t g)
{
	for (int i = 22; i >= 11; i--)
		if (w & (1u << i))
			w ^= g << (i - 11);
	return (w & 0x7FFu) == 0;
}

// A word read in either order is a codeword of the code or of its reciprocal; all zeros or all ones are noise
static bool dcs_codeword(uint32_t w)
{
	return w != 0 && w != 0x7FFFFFu && (golay_codeword(w, 0xC75u) || golay_codeword(w, 0xAE3u));
}

static uint32_t rot23(uint32_t w, unsigned r)
{
	return r ? ((w << r) | (w >> (23 - r))) & 0x7FFFFFu : w;
}

static uint32_t rev23(uint32_t w)
{
	uint32_t r = 0;

	for (unsigned i = 0; i < 23; i++)
		r |= ((w >> i) & 1u) << (22 - i);
	return r;
}

// A codeword read off the average names one of the radio's standard DCS codes (tones.h), whatever its start
static bool dcs_standard(uint32_t code)
{
	for (unsigned i = 0; i < TONES_DCS_COUNT; i++)
		if (tones_dcs[i] == code)
			return true;
	return false;
}

// The code's 9 bits (0x8000: inverted) from a codeword read off the average: the start, order and sign whose data
// bits end in 100, the code's fixed bits, and that is a standard code (several starts of one word end in 100);
// 0x7FFF none. Once a lock, not a sample
static uint16_t dcs_code_of(uint32_t w)
{
	for (unsigned inv = 0; inv < 2; inv++) {
		for (unsigned order = 0; order < 2; order++) {
			uint32_t w0 = inv ? ~w & 0x7FFFFFu : w;

			if (order)
				w0 = rev23(w0);
			for (unsigned r = 0; r < 23; r++) {
				uint32_t c = rot23(w0, r);

				if (golay_codeword(c, 0xC75u) && ((c >> 20) & 7u) == 4u && dcs_standard((c >> 11) & 0x1FFu))
					return (uint16_t)(((c >> 11) & 0x1FFu) | (inv ? 0x8000u : 0));
			}
		}
	}
	return 0x7FFF;
}

// The waveform off a 1 bit, from the word just read: each place in the bit, the mean over the 23 bits of the bins
// there, each with its bit's sign. A bin's own average still holds the 4FSK of its last 16 visits, as strong as the
// code itself; the mean of 23 takes that down almost five times. (Telling the places next to a change of bit apart
// as well left too few bins in each and did worse on the recordings)
static void dcs_shape(air_softmodem_adapt_t *a, uint32_t w, unsigned off, int32_t mean)
{
	for (unsigned j = 0; j < 8; j++) {
		int32_t sum = 0;

		for (unsigned k = 0; k < 23; k++) {
			int32_t d = a->dcs_avg[(off + 8 * k + j) % AIR_ADAPT_DCS_BINS] - mean;

			sum += (w >> k) & 1u ? d : -d;
		}
		a->dcs_shape[j] = (int16_t)(sum / 23);
	}
	a->dcs_w = w;
	a->dcs_off = (uint8_t)off;
}

// Once a word: the average's mean, its bits, a lock taken or kept and its waveform. Not inlined: it runs once a word,
// and inlined into dcs_sample it would go with it into RAM
__attribute__((noinline)) static void dcs_word(air_softmodem_adapt_t *a, bool sig)
{
	int32_t mean = 0, best_e = -1, best_amp = 0;
	uint32_t best_w = 0;
	unsigned best_off = 0;

	for (unsigned b = 0; b < AIR_ADAPT_DCS_BINS; b++)
		mean += a->dcs_avg[b];
	mean /= AIR_ADAPT_DCS_BINS;
	if (a->dcs_words < DCS_WORDS_MIN) {
		a->dcs_words++;
		return;
	}
	for (unsigned off = 0; off < 8; off++) {
		int32_t e = 0;
		uint32_t w = 0;

		for (unsigned k = 0; k < 23; k++) {
			int32_t sum = 0;

			for (unsigned j = 0; j < 8; j++)
				sum += a->dcs_avg[(off + 8 * k + j) % AIR_ADAPT_DCS_BINS] - mean;
			if (sum > 0)
				w |= 1u << k;
			e += sum < 0 ? -sum : sum;
		}
		if (e > best_e) {
			best_e = e;
			best_w = w;
			best_off = off;
			best_amp = e / (23 * 8);
		}
	}
	// A lock is taken only under a signal the receiver is locked to: on noise alone, the average over a few words
	// can pass for a codeword now and then (777 and 662 locked so for a moment on a radio, #999)
	// Chance makes a codeword of noise once in 1000 reads, some 50 of which are in every call: a lock takes a standard
	// code's word, and until the same code is read again it isn't reported and ends at the first word that is neither
	if (dcs_codeword(best_w) && (a->dcs_lock || sig)) {
		uint16_t code = a->dcs_lock && a->dcs_seen >= DCS_AGREE ? a->dcs_cand : dcs_code_of(best_w);

		if (!a->dcs_lock && code != 0x7FFF) {
			a->dcs_lock = true;
			a->dcs_seen = 1;
			a->dcs_cand = code;
		} else if (a->dcs_lock && a->dcs_seen < DCS_AGREE) {
			if (code != a->dcs_cand) {
				a->dcs_lock = false;
			} else if (++a->dcs_seen == DCS_AGREE) {
				adapt_view.dcs_code = code;
				adapt_view.dcs_locks++;
			}
		}
		a->dcs_bad = 0;
		if (a->dcs_lock)
			dcs_shape(a, best_w, best_off, mean);
	} else if (a->dcs_lock && (a->dcs_seen < DCS_AGREE || ++a->dcs_bad >= DCS_BAD_MAX)) {
		a->dcs_lock = false;
		adapt_view.dcs_code = 0;
	}
	adapt_view.dcs_amp = (uint16_t)best_amp;
}

// The waveform at bin b: its place in the bit's shape, with the bit's sign
RFOUNDRY_HOT_CODE static int32_t dcs_at(const air_softmodem_adapt_t *a, uint32_t b)
{
	uint32_t rel = b >= a->dcs_off ? b - a->dcs_off : b + AIR_ADAPT_DCS_BINS - a->dcs_off;
	int32_t v = a->dcs_shape[rel & 7u];

	return (a->dcs_w >> (rel >> 3)) & 1u ? v : -v;
}

// One input sample: into its bin's average and, locked, the word's waveform off it (between two bins, a straight line: the
// difference times the place's top 8 bits stays in 32 bits)
RFOUNDRY_HOT_CODE static int32_t dcs_sample(air_softmodem_adapt_t *a, int32_t x, bool sig)
{
	uint32_t b = a->dcs_pos >> 16, b2 = b + 1u < AIR_ADAPT_DCS_BINS ? b + 1u : 0;
	int32_t avg = a->dcs_avg[b], y = x;

	if (a->dcs_lock) {
		int32_t t = dcs_at(a, b);

		y = x - (t + (((dcs_at(a, b2) - t) * (int32_t)((a->dcs_pos >> 8) & 0xFFu)) >> 8));
	}
	a->dcs_avg[b] = (int16_t)(avg + ((x - avg) >> DCS_AVG_SHIFT));
	a->dcs_pos += a->dcs_step;
	if (a->dcs_pos >= DCS_POS_WRAP) {
		a->dcs_pos -= DCS_POS_WRAP;
		dcs_word(a, sig);
	}
	return y;
}

// The notch on one input sample, once a tone is picked. 32 bits, as the rest of the sample path (6), the samples at
// half scale. Written as differences from a double zero and a double pole at DC: y = g (x - 2 x1 + x2 + (2 - 2 cos w)
// x1) + 2 y1 - y2 - (2 + a1) y1 + (1 - a2) y2. The small terms keep 20 bits of their own: plain coefficients x 2^14
// put the zero of a 69.3 Hz notch 0.7 Hz off the tone, a fifth of its width, and it took the tone down by 14 dB
// only. The small terms are under 0.06 for the highest tone (x 2^20: 63,000). Only y passes the samples' 2^14, on a
// tap whose peaks come near full scale: it may reach twice that, and no product passes 2^31. The output's clip is the
// caller's, outside the loop: one inside it put the tone's line back at every peak (an HR_C6000's FM copy, outer
// levels at 17,500 counts, lost a third of the frames under a tone)
#define NOTCH_MAX	32767
RFOUNDRY_HOT_CODE static int32_t notch(air_softmodem_adapt_t *a, int32_t x)
{
	int32_t xs = x / 2, u, y;

	u = xs - 2 * a->x1 + a->x2 + ((a->ndc * a->x1) >> 20);
	y = ((a->ng * u) >> 14) + 2 * a->y1 - a->y2 - ((a->nda * a->y1) >> 20) + ((a->ne * a->y2) >> 20);
	y = y > NOTCH_MAX ? NOTCH_MAX : y < -NOTCH_MAX ? -NOTCH_MAX : y;
	a->x2 = a->x1;
	a->x1 = xs;
	a->y2 = a->y1;
	a->y1 = y;
	return 2 * y;
}
#endif

SM_HOT static int line_back(const air_softmodem_t *m, unsigned back)
{
	int at = (int)m->line_at - 1 - (int)back;

	return m->line[at < 0 ? at + LINE : at];
}

#if CONFIG_AIR_RX_ADAPT
static int sample_fraction(const air_softmodem_t *m)
{
	if (!eq_only(m))
		return m->sub;
	uint16_t mode = air_softmodem_eq_experiment;
	int bias = air_exp_phase_bias(mode);
	if (air_exp_effective(mode) & AIR_EXP_ADAPT_PHASE)
		bias += session_phase_q8 / 256;
	return fxp_clamp(m->sub + bias, -16, 16);
}

// Symbol-centered sample `back` samples back, on the symbol's own fraction (as emit takes it), in soft units
RFOUNDRY_HOT_CODE static int32_t soft_at(const air_softmodem_t *m, unsigned back)
{
	int32_t x = line_back(m, back) * 16;

	int sub = sample_fraction(m);
	if (sub > 0)
		x += sub * (line_back(m, back - 1u) - line_back(m, back));
	else if (sub < 0)
		x -= sub * (line_back(m, back + 1u) - line_back(m, back));
	x = ((x - m->off / 16) * (int32_t)m->scale) / 4096;
	if (eq_only(m) && (air_exp_effective(air_softmodem_eq_experiment) & AIR_EXP_TRACK_DC))
		x -= session_dc / 256;
	if (eq_only(m) && air_exp_voice_level(air_softmodem_eq_experiment))
		x = x * session_level_q12 / 4096;
	return m->hp_leak ? x - m->base / 16 : x;	// emit's baseline (a slope tap runs no equalizer)
}

// Fit a three-tap, symbol-spaced equalizer plus offset to the known sync.
// Q12 coefficients and regularization towards an identity filter bound the fit.
// Exclude the sync endpoints because its future/past neighbors may be absent.
static void cc_train(const air_softmodem_t *m, const air_sync_t *s, unsigned first)
{
	int32_t gram[4][4] = {{0}}, rhs[4] = {0};
	int32_t w[4] = {0, 4096, 0, 0};
	for (unsigned k = 1; k + 1 < s->nsyms; k++) {
		unsigned back = first - k * SPS;
		int32_t x[4] = {
			fxp_clamp(soft_at(m, back + SPS) / 8, -32, 32),
			fxp_clamp(soft_at(m, back) / 8, -32, 32),
			fxp_clamp(soft_at(m, back - SPS) / 8, -32, 32), 4
		};
		int32_t target = 4 * air_sym_level(air_sym_get(s->syms, (uint16_t)k));
		for (unsigned i = 0; i < 4; i++) {
			rhs[i] += x[i] * target;
			for (unsigned j = 0; j < 4; j++)
				gram[i][j] += x[i] * x[j];
		}
	}
	for (unsigned i = 0; i < 4; i++)
		gram[i][i] += i == 3 ? 256 : 2560;
	rhs[1] += 2560;
	for (unsigned pass = 0; pass < 5; pass++) {
		for (unsigned i = 0; i < 4; i++) {
			int32_t value = rhs[i] * 4096;
			for (unsigned j = 0; j < 4; j++)
				if (i != j)
					value -= gram[i][j] * w[j];
			w[i] = fxp_clamp(value / gram[i][i], i == 1 ? 2867 : -2048, i == 1 ? 4915 : 2048);
		}
	}
	for (unsigned i = 0; i < 4; i++)
		cc_ridge[i] = (int16_t)w[i];
}

static int32_t cc_equalize(const air_softmodem_t *m, int32_t value)
{
	return (cc_ridge[0] * soft_at(m, m->due + SPS) + cc_ridge[1] * value +
		cc_ridge[2] * soft_at(m, m->due - SPS) + cc_ridge[3] * 32) / 4096;
}


#include "p25_neural_weights.h"

// Quantized inference on the native modem's interpolated, normalized line.
static void nn_layer(const int8_t *input, unsigned inputs, int8_t *output,
                     unsigned outputs, const int8_t *weights, const int32_t *bias,
                     const int32_t *mul, bool relu)
{
    for (unsigned j = 0; j < outputs; j++) {
        int32_t a = bias[j];
        for (unsigned i = 0; i < inputs; i++)
            a += input[i] * *weights++;
        int32_t q = (int32_t)(((int64_t)a * mul[j] + 32768) >> 16);
        output[j] = (int8_t)fxp_clamp(q, relu ? 0 : -127, 127);
    }
}

static int32_t neural_metric(const air_softmodem_t *m, int32_t v, bool small)
{
    int8_t x[8], a[24], b[24], logits[4];
    // Half-symbol positions on the native five-sample line.
    if (!m->locked || m->due < 10 || m->due + 9 >= LINE)
        return v;
    int32_t input_mul = small ? NN14_INPUT_MUL : NN19_INPUT_MUL;
    for (int i = -3; i <= 3; i++) {
        unsigned twice = (unsigned)(2 * m->due - i * SPS);
        unsigned back = twice / 2;
        int32_t raw = soft_at(m, back);
        if (twice & 1)
            raw = (raw + soft_at(m, back + 1)) / 2;
        raw = fxp_clamp(raw, -256, 256);
        x[i + 3] = (int8_t)fxp_clamp((raw * input_mul + 32768) >> 16, -127, 127);
    }
    x[7] = (int8_t)fxp_clamp((fxp_clamp(v,-256,256) * input_mul + 32768) >> 16, -127, 127);
    if (small) {
        nn_layer(x, 8, a, 16, nn14_w0, nn14_b0, nn14_m0, true);
        nn_layer(a, 16, b, 16, nn14_w1, nn14_b1, nn14_m1, true);
        nn_layer(b, 16, logits, 4, nn14_w2, nn14_b2, nn14_m2, false);
    } else {
        nn_layer(x, 8, a, 24, nn19_w0, nn19_b0, nn19_m0, true);
        nn_layer(a, 24, b, 24, nn19_w1, nn19_b1, nn19_m1, true);
        nn_layer(b, 24, logits, 4, nn19_w2, nn19_b2, nn19_m2, false);
    }
    int max = logits[0];
    for (unsigned i = 1; i < 4; i++)
        if (logits[i] > max)
            max = logits[i];
    static const int levels[4] = {32, 96, -32, -96};
    int32_t sum = 0, weighted = 0;
    for (unsigned i = 0; i < 4; i++) {
        unsigned diff = (unsigned)(max - logits[i]);
        unsigned probability = nn_exp[diff > 128 ? 128 : diff];
        sum += probability;
        weighted += (int32_t)probability * levels[i];
    }
    return (65 * (weighted / sum) + 35 * v) / 100;
}

// The equalizer on the symbol whose soft value is v (due samples back): the symbols before it from its own memory,
// those after it from the line. Decision directed, normalized LMS towards the level decided, only on fresh timing.
// The center tap stays within 0.7-1.2: free, it has a second resting point near 0.4, where the outer levels fall on
// the inner ones and every decision holds it there. A side tap past 0.5 is a runaway: back to a pass-through
RFOUNDRY_HOT_CODE static int32_t equalize(air_softmodem_t *m, int32_t v)
{
	air_eq_t *a = m->ad ? &m->ad->eq : &session_eq;
	int32_t x[AIR_ADAPT_EQ_TAPS], y = 0, norm = 64;	// (64: a step that stays small on a weak sample)

	for (unsigned k = 0; k < EQ_MID; k++) {
		x[EQ_MID - 1 - k] = a->eq_past[k];
		x[EQ_MID + 1 + k] = soft_at(m, m->due - (k + 1) * SPS);
	}
	x[EQ_MID] = v;
	for (unsigned k = 0; k < AIR_ADAPT_EQ_TAPS; k++) {
		y += a->eq_w[k] * x[k];
		norm += x[k] * x[k];
	}
	y /= EQ_ONE;
	if (fresh(m)) {
		// One divide a symbol: the step x 2^16, then each tap's share (mu x e x x / norm, x 16384)
		int target = decide(m, y);
		if (!m->ad && session_train_left) {
			const air_sync_t *sync = &m->p->sync[0];
			unsigned index = sync->nsyms - session_train_left;
			target = air_sym_level(air_sym_get(sync->syms, (uint16_t)index)) * (AIR_SOFT_OUTER / 3);
		}
		int32_t g = (target - y) * 65536 / norm;
		bool runaway = false;

		unsigned shift = eq_only(m) ? air_exp_eq_shift(air_softmodem_eq_experiment) : EQ_MU_SHIFT;
		for (unsigned k = 0; k < AIR_ADAPT_EQ_TAPS; k++) {
			int32_t w = a->eq_w[k] + ((g * x[k]) >> (16 - 14 + shift));

			if (k != EQ_MID && (w > EQ_ONE / 2 || w < -EQ_ONE / 2))
				runaway = true;
			a->eq_w[k] = (int16_t)(w > 32767 ? 32767 : w < -32767 ? -32767 : w);
		}
		if (a->eq_w[EQ_MID] < EQ_ONE * 7 / 10)
			a->eq_w[EQ_MID] = EQ_ONE * 7 / 10;
		if (a->eq_w[EQ_MID] > EQ_ONE * 12 / 10)
			a->eq_w[EQ_MID] = EQ_ONE * 12 / 10;
		if (runaway) {
			memset(a->eq_w, 0, sizeof a->eq_w);
			a->eq_w[EQ_MID] = EQ_ONE;
			adapt_view.eq_resets++;
		}
		adapt_view.eq_center = a->eq_w[EQ_MID];
	}
	memmove(&a->eq_past[1], &a->eq_past[0], (EQ_MID - 1) * sizeof a->eq_past[0]);
	a->eq_past[0] = (int16_t)(v > 32767 ? 32767 : v < -32767 ? -32767 : v);
	return y;
}
#endif

SM_HOT static void flush(air_softmodem_t *m)
{
	uint8_t hard[AIR_SOFTMODEM_CHUNK / 4];
	air_chunk_t c;

	if (!m->n)
		return;
	memset(hard, 0, sizeof hard);
	for (unsigned i = 0; i < m->n; i++) {
		int v = m->soft[i];

		air_sym_put(hard, (uint16_t)i, m->p->levels == 2 ? (v >= 0 ? 1 : 3)
			    : v >= 2 * AIR_SOFT_OUTER / 3 ? 1 : v >= 0 ? 0 : v >= -2 * AIR_SOFT_OUTER / 3 ? 2 : 3);
	}
	c.t_us = m->t_chunk_us;
	c.nsyms = m->n;
	c.sync_at = m->sync_at;
	c.sync_id = m->sync_id;
	c.flags = m->flags;
	c.rssi_dbm = 0;
	c.hard = hard;
	c.soft = m->soft;
	m->n = 0;
	m->out(&c, m->ctx);
}

// A slope tap's leak over a symbol, x 2^14: e^-a, a = (input samples a symbol) / 2^leak, by its series to the cube
// (a is 0.32 at most: rx_fit keeps the leak's corner to a twentieth of the symbol rate). Once a symbol, not kept:
// the state has no room to spare (air_softmodem_t)
static int32_t two_rs(const air_softmodem_t *m)
{
	int32_t a = (int32_t)(((uint32_t)m->rate_hz << 14) / ((uint32_t)m->p->sym_rate << m->leak));
	int32_t a2 = (a * a) >> 14, a3 = (a2 * a) >> 14;

	return fxp_clamp(16384 - a + a2 / 2 - a3 / 6, 0, 16384);
}

// The symbol whose center is due samples back leaves the line. t_us: the time of the input sample in hand, less the
// filters' delay
SM_HOT static void emit(air_softmodem_t *m, uint32_t t_us)
{
	int32_t x = line_back(m, m->due) * 16, v;
	bool sync;

	// Between two samples: straight line to the neighbor on the side the fit's minimum leaned to
	int sub = m->sub;
#if CONFIG_AIR_RX_ADAPT
	sub = sample_fraction(m);
#endif
	if (sub > 0)
		x += sub * (line_back(m, m->due - 1u) - line_back(m, m->due));
	else if (sub < 0)
		x -= sub * (line_back(m, m->due + 1u) - line_back(m, m->due));
	if (RFOUNDRY_SLOPE_TAP && m->leak) {
		// The two halves (TWO_K above), x16 line units. The line's symbols are sums at the leak's corner: a
		// symbol's step (it less the one before, decayed by the leak's rs) is the slope summed over that symbol.
		// The half before sums the steps at the corner, q a symbol: it is this symbol's line value and two_past
		// (q x the last half before, less rs x the last line value). The half ahead weighs the k-th step ahead by
		// q^(k-1): over the symbols' values, the newer of each pair less rs times the older. The halves take any
		// offset out between them: the sync's offset only comes off the line's share
		int32_t newer = 0, older = 0, xj = x, rs = two_rs(m), past, two;

		for (unsigned j = 0; j < TWO_K; j++) {
			older += two_q[j] * xj;
			xj = line_back(m, m->due - (j + 1) * SPS) * 16;
			newer += two_q[j] * xj;
		}
		past = m->two_past * 2 + x;
		m->two_past = (int16_t)fxp_clamp((((past * TWO_Q) >> 14) - ((x * rs) >> 14)) / 2, -32768, 32767);
		two = (past - ((newer >> 14) - (((older >> 14) * rs) >> 14))) / 2;
		x -= m->off / 16;
		x += ((two - x) * TWO_MIX) / 16;
		v = (x * (int32_t)m->scale) / 4096;
	} else {
		v = ((x - m->off / 16) * (int32_t)m->scale) / 4096;
	}
	if ((RFOUNDRY_SLOPE_TAP && m->leak) || m->hp_leak) {
		// A slope tap or a high-pass undone: the baseline the last symbols left (each symbol's distance from the
		// level it is nearest, averaged; an overshoot past the outer level counts more, BASE_OVER) comes off, so a
		// run of one level that the leak lets sag still slices right (a header's long runs left the call's first
		// voice unit unreadable without it)
		int32_t d, e;

		v -= m->base / 16;
		d = m->p->levels == 2 ? (v >= 0 ? AIR_SOFT_OUTER : -AIR_SOFT_OUTER)
		    : v >= 2 * AIR_SOFT_OUTER / 3 ? AIR_SOFT_OUTER : v >= 0 ? AIR_SOFT_OUTER / 3
		    : v >= -2 * AIR_SOFT_OUTER / 3 ? -AIR_SOFT_OUTER / 3 : -AIR_SOFT_OUTER;
		e = m->base + (((v - d) * 16) >> (v > BASE_OVER || v < -BASE_OVER ? BASE_OVER_SHIFT : BASE_SHIFT));
		m->base = (int16_t)fxp_clamp(e, -BASE_MAX, BASE_MAX);
	}
#if CONFIG_AIR_RX_ADAPT
	if (eq_only(m)) {
		uint16_t mode = air_softmodem_eq_experiment;
		uint16_t options = air_exp_effective(mode);
		if (mode != session_eq_mode) {
			eq_reset(&session_eq);
			session_eq_mode = mode;
			session_train_left = 0;
			session_dc = 0;
		session_phase_q8 = 0;
			session_level_q12 = 4096;
		}
		if (m->sync_wait == 1 && m->p->nsyncs == 1 && session_train_good &&
		    (mode & AIR_EXP_TRAIN_EQ))
			session_train_left = m->p->sync[0].nsyms;
		if (options & AIR_EXP_TRACK_DC)
			v -= session_dc / 256;
		if (air_exp_voice_level(mode))
			v = v * session_level_q12 / 4096;
		adapt_view.opts = mode == 1 || mode == AIR_EXP_CC_LP ? 0 : AIR_RX_EQ & ~air_softmodem_adapt_off;
		if (adapt_view.opts) {
			if (air_exp_cc_filter(mode))
				v = cc_equalize(m, v);
			else
				v = equalize(m, v);
		}
		if (session_train_left)
			session_train_left--;
		if ((options & AIR_EXP_TRACK_DC) && fresh(m)) {
			int error = v - decide(m, v);
			if (error >= -16 && error <= 16)
				session_dc = fxp_clamp(session_dc + error * 2, -4096, 4096);
		}
		if (air_exp_voice_level(mode) && fresh(m)) {
			int level_error = v - decide(m, v);
			if (level_error >= -16 && level_error <= 16) {
				int step = v >= 0 ? -level_error : level_error;
				session_level_q12 = fxp_clamp(session_level_q12 + step * (mode == AIR_EXP_VOICE_LEVEL_FAST ? 2 : 1), 3584, 4608);
			}
		}
		if ((options & AIR_EXP_ADAPT_PHASE) && fresh(m)) {
			// Small decision-directed timing correction between sync measurements.
			// The derivative is the difference one resampled sample early/late.
			int error = v - decide(m, v);
			int slope = (line_back(m, m->due - 1u) - line_back(m, m->due + 1u)) * (int32_t)m->scale / 512;
			if (error >= -16 && error <= 16 && slope >= -192 && slope <= 192) {
				int step = error * slope * 16 / (slope * slope + 64);
				session_phase_q8 = fxp_clamp(session_phase_q8 - step, -2048, 2048);
			}
		}
		if ((mode & AIR_EXP_CONFIG) && (mode & (AIR_EXP_NN19 | AIR_EXP_NN14)))
			v = neural_metric(m, v, (mode & AIR_EXP_NN14) != 0);
	} else if (m->ad) {
		uint8_t on = (uint8_t)(m->ad->opts & ~air_softmodem_adapt_off);
		int32_t v_in = v;

		adapt_view.opts = on;
		if (on & AIR_RX_EQ)
			v = equalize(m, v);
		// The tone search on the value before the equalizer: adapting on the error, the equalizer follows a low tone
		// in part and hides it (69.3 Hz took 7 s to find behind it, 2 s without). Syncs and coasting give no error
		// worth having: zeros, as the frame they leave out
		if (on & AIR_RX_TONE)
			tone_symbol(m, v_in, fresh(m));
	}
#endif
	if (v > 127)
		v = 127;
	if (v < -127)
		v = -127;
	sync = m->sync_wait && --m->sync_wait == 0;
	if (sync && m->n && m->sync_at >= 0)
		flush(m);		// a chunk names one sync
	if (!m->n) {
		uint32_t out_rate = (uint32_t)m->p->sym_rate * SPS;

		// The line's newest sample sits pos / den of an input sample after t_us (an input sample in 1/16 us)
		m->t_chunk_us = t_us + (uint32_t)m->pos * (16000000u / m->rate_hz) / ((uint32_t)m->den * 16u)
				- (uint32_t)(((uint32_t)m->due * 16 - m->sub) * 62500u / out_rate);
		m->flags = m->gap ? AIR_CHUNK_GAP : 0;
		// Past the profile's sync spacing with none seen (or none ever): the timing is the last one's, or none.
		// (since_sync starts when a sync is found, two sync lengths before its symbols are all out)
		if (m->since_sync > (uint32_t)sync_spacing(m->p) + 2 * AIR_SYNC_SYMS_MAX)
			m->flags |= AIR_CHUNK_FREE_RUN;
		m->gap = false;
		m->sync_at = -1;
	}
	if (sync) {
		m->sync_at = m->n;
		m->sync_id = m->sync_wait_id;
	}
	m->soft[m->n] = (int8_t)v;
	m->n++;
	if (m->since_sync != 0xFFFF)
		m->since_sync++;
#if CONFIG_AIR_RX_ADAPT
	if (m->ad && m->ad->quiet != 0xFFFF && ++m->ad->quiet == (uint32_t)m->p->sym_rate * ADAPT_FORGET_S)
		adapt_reset(m->ad, true);
#endif
	if (m->n == AIR_SOFTMODEM_CHUNK)
		flush(m);
}

// A sync's last symbol center is `back` samples back: take its timing, level and offset
SM_HOT static void commit(air_softmodem_t *m, uint8_t back, uint16_t q_next)
{
	const air_sync_t *s = &m->p->sync[m->cand_sync];
	int32_t lvl = m->cand_lvl, off = m->cand_off;
	uint8_t first = (uint8_t)(back + (s->nsyms - 1) * SPS), d;
	int8_t sub = 0;

#if CONFIG_AIR_RX_ADAPT
	if (eq_only(m)) {
		if (!fresh(m)) {
			// Retain coefficients only briefly, on the same receiver session.
			// Retunes, gaps, longer losses and runaway taps still reset them.
			if ((air_softmodem_eq_experiment & AIR_EXP_KEEP_EQ) && m->since_sync < 4800u)
				memset(session_eq.eq_past, 0, sizeof session_eq.eq_past);
			else
				eq_reset(&session_eq);
		}
		session_train_good = m->cand_q <= 64;
		session_train_left = 0;
		session_dc = 0;
		session_phase_q8 = 0;
		session_level_q12 = 4096;
	} else if (m->ad && !fresh(m))
		adapt_reset(m->ad, false);	// a new lock: the equalizer from a pass-through, the tone kept
#endif
	// The level far from nominal (a tap of unknown or wrong scale): bring the line and the gain to it, so the
	// samples keep their resolution and their headroom
	if (lvl < LVL_NOM * 4 / 5 || lvl > LVL_NOM * 5 / 4) {
		int32_t f = (LVL_NOM * 256) / lvl;	// x 256

		for (unsigned i = 0; i < LINE; i++)
			m->line[i] = (int8_t)fxp_clamp((m->line[i] * f) / 256, -127, 127);
		m->gain = (m->gain * (uint32_t)f) >> 8;		// (f is 1024 at most: 32 bits hold it)
		if (m->gain > GAIN_MAX)
			m->gain = GAIN_MAX;
		m->env = (m->env / f) * 256 + ((m->env % f) * 256) / f;
		m->env_fast = (m->env_fast / f) * 256 + ((m->env_fast % f) * 256) / f;
		off = (off * f) / 256;
		m->two_past = (int16_t)fxp_clamp((m->two_past * f) / 256, -32768, 32767);
		lvl = LVL_NOM;
	}
	m->scale = (uint16_t)(((AIR_SOFT_OUTER / 3) * 65536) / lvl);
	m->off = (int16_t)off;
	m->base = 0;		// the sync's offset is the baseline now
	// Where between the samples the error was least: a parabola through the candidate and its two neighbors
	if (m->cand_prev_q != Q_NONE && q_next != Q_NONE) {
		int32_t a = m->cand_prev_q, b = m->cand_q, c = q_next, curv = a - 2 * b + c;

		if (curv > 0) {
			int32_t x = (8 * (a - c)) / curv;

			sub = (int8_t)(x > 8 ? 8 : x < -8 ? -8 : x);
		}
	}
	// The next symbol to leave moves to the nearest center of the new timing: no symbol is lost or sent twice,
	// whatever the old timing was. It is still ahead of the sync's first symbol (EMIT_AT is past a sync's length)
	d = (uint8_t)((m->due + 5 * SPS - first % SPS) % SPS);
	if (d || sub != m->sub)
		flush(m);		// the symbols before are on the old timing: the next chunk's time is the new one
	m->sub = sub;
#if CONFIG_AIR_RX_ADAPT
	if (eq_only(m) && air_exp_cc_filter(air_softmodem_eq_experiment) &&
	    air_softmodem_eq_experiment != AIR_EXP_CC_LP)
		cc_train(m, s, first);
#endif
	m->due = (uint8_t)(d <= SPS / 2 ? m->due - d : m->due + SPS - d);
	m->sync_wait = (uint8_t)((m->due - first) / SPS + 1);
	m->sync_wait_id = s->id;
	m->since_sync = 0;
#if CONFIG_AIR_RX_ADAPT
	if (m->ad)
		m->ad->quiet = 0;
#endif
	m->locked = true;
	m->cand_q = Q_NONE;
	m->hold = SPS;
}

// The worst fit taken as a sync (Q_MAX, Q_MAX_TONE)
static uint16_t q_max(const air_softmodem_t *m)
{
#if CONFIG_AIR_RX_ADAPT
	uint16_t mode = air_softmodem_eq_experiment;
	if (eq_only(m) && air_exp_cc_filter(mode)) {
		static const uint16_t limits[] = {220, 220, 350, 537};
		return limits[mode - AIR_EXP_CC_LP];
	}
	if (eq_only(m) && air_exp_voice_acquire(mode) && !fresh(m)) {
		static const uint16_t limits[] = {150, 220, 350, 537};
		return mode >= AIR_EXP_VOICE_LEVEL_SLOW ? 150 : limits[mode - AIR_EXP_VOICE_ACQUIRE];
	}
	if (m->ad && (m->ad->opts & ~air_softmodem_adapt_off & AIR_RX_TONE))
		return Q_MAX_TONE;	// only while the notch runs: the looser fit is for the tone it takes out
#else
	(void)m;
#endif
	return Q_MAX;
}

// Fit the symbol-spaced samples that end `back` samples before the line's newest to every pattern; returns the
// least error (past Q_MAX too: the sides of a peak place its bottom), Q_NONE when no pattern's slope is there
SM_HOT static uint16_t search(const air_softmodem_t *m, unsigned back, uint8_t *which, int16_t *lvl, int16_t *off)
{
	int8_t x[AIR_SYNC_SYMS_MAX];
	const air_profile_t *p = m->p;
	int32_t lvl_min = m->gain_known ? LVL_MIN_KNOWN : LVL_MIN_TRACKED;
	int32_t sx = 0, sxx = 0;
	uint16_t best = Q_NONE;
	unsigned summed = 0, squared = 0, valid = m->valid;
	int at = (int)m->line_at - 1 - (int)back;

	// x[k]: the sample k symbols back
	if (at < 0)
		at += LINE;
	for (unsigned k = 0; k < AIR_SYNC_SYMS_MAX; k++) {
		x[k] = m->line[at];
		at -= SPS;
		if (at < 0)
			at += LINE;
	}
	for (unsigned i = 0; valid >> i; i++) {
		const air_sync_t *s = &p->sync[i];
		int32_t n = s->nsyms, sxe = 0, s1 = 0, s2 = 0, det, num, a, b, r, a2;
		uint32_t q;

		if (!(valid >> i & 1))
			continue;
		if (summed != s->nsyms) {
			sx = 0;
			for (int k = 0; k < n; k++)
				sx += x[k];
			summed = s->nsyms;
		}
		for (int k = 0; k < n; k++) {
			int e = air_sym_level(air_sym_get(s->syms, (uint16_t)k));

			sxe += x[n - 1 - k] * e;
			s1 += e;
			s2 += e * e;
		}
		det = n * s2 - s1 * s1;
		num = n * sxe - s1 * sx;
		// Most samples stop here: no slope of the pattern's sign and size
		if (num * 256 < lvl_min * det)
			continue;
		a = (num * 256) / det;				// level, line units x 256
		b = (sx * 256 - a * s1) / n;			// offset, x 256
		if (a > LVL_MAX || b > OFF_MAX || b < -OFF_MAX)
			continue;
		if (squared != s->nsyms) {
			sxx = 0;
			for (int k = 0; k < n; k++)
				sxx += x[k] * x[k];
			squared = s->nsyms;
		}
		r = sxx - (a * sxe + b * sx) / 256;		// what the line leaves: the sum of squared errors
		if (r < 0)
			r = 0;
		a2 = ((a * a) >> 16) * n;
		q = ((uint32_t)r << 8) / (uint32_t)a2;
		if (q >= Q_NONE)
			q = Q_NONE - 1;
		if (q >= best)
			continue;
		best = (uint16_t)q;
		*which = (uint8_t)i;
		*lvl = (int16_t)a;
		*off = (int16_t)b;
	}
	return best;
}

// Can a pattern end at the newest sample: all its large steps there but one (steps: the sample's phase's bits)
SM_HOT static bool gate(const air_softmodem_t *m, unsigned steps)
{
	for (unsigned i = 0, valid = m->valid; valid; i++, valid >>= 1) {
		unsigned v = (steps ^ m->gate_up[i]) & m->gate_mask[i];
#if CONFIG_AIR_RX_ADAPT
		if (eq_only(m) && air_exp_cc_filter(air_softmodem_eq_experiment)) {
			v &= v - 1u;
			if (air_softmodem_eq_experiment >= AIR_EXP_CC_LOOSE)
				v &= v - 1u;
		}
		if (eq_only(m) && air_exp_voice_acquire(air_softmodem_eq_experiment) && !fresh(m)) {
			v &= v - 1u;
			if (air_softmodem_eq_experiment >= AIR_EXP_VOICE_ACQUIRE_LOOSE && air_softmodem_eq_experiment <= AIR_EXP_VOICE_ACQUIRE_WIDEST)
				v &= v - 1u;
		}
#endif

		if ((valid & 1) && !(v & (v - 1)))
			return true;
	}
	return false;
}

// One filtered sample v (summed input counts, before the gain) into the line; t_us as emit's
SM_HOT static void filtered(air_softmodem_t *m, int32_t v, uint32_t t_us)
{
	int32_t y = fxp_clamp(fxp_scale16(v, m->gain), -127, 127);
	unsigned at = m->line_at, ph = m->phase;
	unsigned steps = ((unsigned)m->steps[ph] << 1 | (unsigned)(y > m->line[at >= SPS ? at - SPS : at + LINE - SPS])) & 0xFFFFu;
	uint16_t q = Q_NONE;
	uint8_t which = 0;
	int16_t lvl = 0, off = 0;

	m->line[at] = (int8_t)y;
	m->line_at = (uint8_t)(at + 1 == LINE ? 0 : at + 1);
	m->steps[ph] = (uint16_t)steps;
	m->phase = (uint8_t)(ph + 1 == SPS ? 0 : ph + 1);
	if (m->line_n < LINE) {
		m->line_n++;
		return;
	}
	m->due++;
	// The fit, where it can matter: on a peak being climbed, and where the gate lets a pattern through. A peak's
	// near side is the sample before, fitted now if it was not then
	if (!m->hold && (m->cand_q != Q_NONE || gate(m, steps))) {
		q = search(m, 0, &which, &lvl, &off);
		if (!m->fitted && q <= q_max(m)) {
			uint8_t w;
			int16_t l, o;

			m->last_q = search(m, 1, &w, &l, &o);
		}
		m->fitted = true;
	} else {
		m->fitted = false;
	}
	if (m->hold) {
		m->hold--;
	} else if (m->cand_q != Q_NONE) {
		// Climbing a peak: on while the error still falls, taken as soon as it rises
		if (q < m->cand_q) {	// (a candidate is q_max() or better)
			m->cand_prev_q = m->cand_q;
			m->cand_q = q;
			m->cand_sync = which;
			m->cand_lvl = lvl;
			m->cand_off = off;
		} else {
			commit(m, 1, q);
		}
	} else if (q <= q_max(m)) {
		m->cand_prev_q = m->last_q;
		m->cand_q = q;
		m->cand_sync = which;
		m->cand_lvl = lvl;
		m->cand_off = off;
	}
	m->last_q = q;
	while (m->due >= EMIT_AT) {
		emit(m, t_us);
		m->due = (uint8_t)(m->due - SPS);
	}
	// A lock ends when the syncs stop coming: the averages follow the input again
	if (m->locked && m->since_sync > (sync_spacing(m->p) ? 2u * sync_spacing(m->p) : 4800u) + 2 * AIR_SYNC_SYMS_MAX)
		m->locked = false;
}

// Front-end level tracking and the selected sample-domain response correction.
static inline __attribute__((always_inline)) int32_t rx_condition(air_softmodem_t *m, int32_t x, int32_t target, unsigned box,
                                   unsigned track_min, unsigned track_max)
{
	int32_t v;
	if (m->eq) {
		// The taps run from the newest sample back
		unsigned q = m->eq_pos = (uint8_t)((m->eq_pos + 1u) & (EQ_MAX - 1u));
		int32_t a = 0;

		m->eq_in[q] = (int16_t)x;
		for (unsigned k = 0; k < m->eq_n; k++)
			a += (int32_t)m->eq[k] * m->eq_in[(q - k) & (EQ_MAX - 1u)];
		x = fxp_sat16(a >> 14);
	}
	v = x - (m->dc >> 10);

	if (!m->locked) {
		m->dc += (x * 1024 - m->dc) >> m->track_shift;
		if (!m->gain_known) {
			// A random 4-level signal averages 2 levels in magnitude, a 2-level one its only level, 3
			int32_t mag = v < 0 ? -v : v;

			m->env += (mag * 1024 - m->env) >> m->track_shift;
			m->env_fast += (mag * 1024 - m->env_fast) >> track_min;
			if (m->env < 1024)
				m->env = 1024;
			// The level stepped by half or double (a signal after a quiet carrier, or the other way): the
			// slow averages would take hundreds of ms to follow, the gain clipping or starving every symbol
			// meanwhile. They start over at their fastest
			if (m->env_fast > 2 * m->env || 2 * m->env_fast < m->env) {
				m->env = m->env_fast < 1024 ? 1024 : m->env_fast;
				m->track_shift = (uint8_t)track_min;
				m->track_n = (uint16_t)(1u << track_min);
			}
			m->gain = (((uint32_t)target << 26) / (uint32_t)m->env) / box;
		}
		if (m->track_shift < track_max && --m->track_n == 0) {
			m->track_shift++;
			m->track_n = (uint16_t)(1u << m->track_shift);
		}
	}
	return v;
}

#if CONFIG_AIR_RX_ADAPT
// Native 24 kHz Phase 1: one hardware sample produces one filter sample. No
// resampler history, fractional phase generator, slope tap or 8 kHz board FIR.
static inline __attribute__((always_inline)) void native24_rx(air_softmodem_t *m, const int16_t *samples, uint16_t n, uint32_t t_us)
{
	uint8_t profile = air_softmodem_eq_profile;
	const int16_t *taps = profile >= 2 && profile < P25_RX_EQ_PROFILES ? p25_native24_eq[profile - 2] : NULL;
	uint8_t count = taps ? 5u : 0u, center = taps ? 2u : 0u;
	// Profile 1 is an independent centre-weighted five-sample symbol integrator.
	// Default uses the existing five-sample box or the 24 kHz control FIR.
	uint8_t filter = profile == 1 ? 2u : air_exp_cc_filter(air_softmodem_eq_experiment) ? 1u : 0u;
	if (m->eq != taps || m->eq_n != count || m->eq_at != center || cc_fir_active != filter) {
		m->eq = taps;
		m->eq_n = count;
		m->eq_at = center;
		air_softmodem_rx_reset(m);
		cc_fir_active = filter;
	}
	if (m->running) {
		int32_t d = (int32_t)(t_us - m->t_next_us);
		if (d > HOLE_US || d < -HOLE_US)
			air_softmodem_rx_reset(m);
	}
	m->running = true;
	unsigned span = filter == 1u ? CC_FIR_TAPS : SPS;
	uint32_t delay_us = (uint32_t)(span - 1u) * 500000u / 24000u + (uint32_t)center * 1000000u / 24000u;
	uint32_t remainder = 0;
	for (unsigned i = 0; i < n; i++) {
		int16_t sample = fxp_sat16(rx_condition(m, samples[i], 2 * LINE_LVL, SPS, TRACK_SHIFT_MIN + 2, TRACK_SHIFT_MAX + 2));
		int32_t value;
		if (filter == 1u) {
			value = cc_filter_sample(sample);
		} else {
			unsigned at = m->sum_at;
			m->acc += sample - m->sum[at];
			m->sum[at] = sample;
			m->sum_at = (uint8_t)((at + 1u) % SPS);
			value = m->acc;
			if (filter == 2u) {
				unsigned oldest = m->sum_at;
				value = (value + m->sum[(oldest + 1u) % SPS] + 3 * m->sum[(oldest + 2u) % SPS]
					      + m->sum[(oldest + 3u) % SPS]) / 2;
			}
		}
		filtered(m, value, t_us - delay_us);
		t_us += 41u;
		remainder += 16000u;
		if (remainder >= 24000u) {
			remainder -= 24000u;
			t_us++;
		}
	}
	m->t_next_us = t_us;
	flush(m);
}
#endif

SM_HOT void air_softmodem_rx(air_softmodem_t *m, const int16_t *samples, uint16_t n, uint32_t t_us)
{
#if CONFIG_AIR_RX_ADAPT
	if (m->rate_hz == 24000u && m->p->sym_rate == 4800u && m->p->shape == AIR_SHAPE_C4FM && eq_only(m) && !m->hp_leak && !m->leak) {
		native24_rx(m, samples, n, t_us);
		return;
	}
#endif
	uint32_t us_q = 1000000u / m->rate_hz, us_r = 1000000u % m->rate_hz, us_acc = 0;
	uint32_t out_rate = (uint32_t)m->p->sym_rate * SPS;
	// Genuine 24 kHz C4FM already arrives on the five-sample-per-symbol
	// processing grid; no fractional sample synthesis is needed.
	bool direct_rate = m->rate_hz == 24000u && out_rate == 24000u && m->p->shape == AIR_SHAPE_C4FM;
	// From the newest input sample back to the newest filtered one: the interpolator's 47.5 / 12 input samples
	// (less the phase, below), half the receive filter and the equalizer's time 0
#if AIR_SOFTMODEM_NXDN_RX
	unsigned span = m->fir ? AIR_SOFTMODEM_NXDN_TAPS : m->box;
#else
	unsigned span = m->box;
#endif
#if CONFIG_AIR_RX_ADAPT
	if (eq_only(m) && m->p->shape == AIR_SHAPE_C4FM && m->rate_hz == 8000) {
		uint8_t profile = air_softmodem_eq_profile;
		const int16_t *taps = board_rx_eq;
		uint8_t count = board_rx_eq_n, center = board_rx_eq_at;
		if (profile == 1) {
			taps = NULL;
			count = center = 0;
		} else if (profile >= 2 && profile < P25_RX_EQ_PROFILES) {
			taps = p25_rx_eq_profiles[profile - 2];
			count = 8;
			center = 3;
		}
		if (taps != m->eq || count != m->eq_n || center != m->eq_at) {
			m->eq = taps;
			m->eq_n = count;
			m->eq_at = center;
			air_softmodem_rx_reset(m);
		}
	}

	bool cc_fir = eq_only(m) && m->p->sym_rate == 4800 && air_exp_cc_filter(air_softmodem_eq_experiment);
	if (cc_fir != cc_fir_active && eq_only(m)) {
		air_softmodem_rx_reset(m);
		cc_fir_active = cc_fir;
	}
	if (cc_fir)
		span = CC_FIR_TAPS;
#endif
	uint32_t delay_us = (direct_rate ? 0u : (uint32_t)((47500000ull / 12) / m->rate_hz)) + (uint32_t)(span - 1) * 500000u / out_rate +
			    (m->eq ? (uint32_t)m->eq_at * 1000000u / m->rate_hz : 0);
	int32_t target = (m->p->levels == 4 ? 2 : 3) * LINE_LVL;
	unsigned box = m->box, den = m->den;
	unsigned rate_shift = m->rate_hz >= 24000u ? 2u : m->rate_hz >= 16000u ? 1u : 0u;
	unsigned track_min = TRACK_SHIFT_MIN + rate_shift, track_max = TRACK_SHIFT_MAX + rate_shift;
	// What a filtered sample's step adds to the interpolator phase: whole phases, and the rest in 1/den
	unsigned ph_step = (unsigned)m->step * PHASES / den, ph_rstep = (unsigned)m->step * PHASES % den;

	if (m->running) {
		int32_t d = (int32_t)(t_us - m->t_next_us);

		if (d > HOLE_US || d < -HOLE_US)
			air_softmodem_rx_reset(m);
	}
	m->running = true;
	unsigned leak = RFOUNDRY_SLOPE_TAP ? m->leak : 0, hp_leak = m->hp_leak, ishift = 0;

	// The sum of a derivative is the deviation times about the samples a symbol takes: shifted back by as many bits,
	// a symbol's level comes out near the tap's own peak, with room to the 16-bit limit
	while (leak && ((uint32_t)m->p->sym_rate << ishift) < m->rate_hz && ishift < 8)
		ishift++;

	for (unsigned i = 0; i < n; i++) {
		int32_t x = samples[i], v;
		unsigned at = (m->in_at + 1u) & (TAPS - 1u);

#if CONFIG_AIR_RX_ADAPT
		if (m->ad && (m->ad->opts & AIR_RX_DCS) && !(air_softmodem_adapt_off & AIR_RX_DCS))
			x = fxp_sat16(dcs_sample(m->ad, x, m->locked));
		if (m->ad && m->ad->sel != TONE_UNPICKED && !(air_softmodem_adapt_off & AIR_RX_TONE))
			x = fxp_sat16(notch(m->ad, x));
#endif

		if (leak || hp_leak) {
			// A slope tap or a high-pass to undo: the tap's offset off (the sum would multiply it; a derivative
			// has none of its own, so the average always runs), then the leaky sum. |x| < 2^16, so the sum stays
			// under 2^(16 + leak)
			int32_t d = x - (m->slope_dc >> SLOPE_DC_SHIFT);

			m->slope_dc += (x * (1 << SLOPE_DC_SHIFT) - m->slope_dc) >> m->slope_shift;
			if (m->slope_shift < SLOPE_DC_SHIFT && ++m->slope_n == 0)
				m->slope_shift++;
			if (leak) {
				m->integ += d - (m->integ >> leak);
				x = fxp_sat16(m->integ >> ishift);
			} else {
				// H(s) = s / (s + wc) undone: 1 + wc / s, the sum of the samples times wc a sample
				m->integ += d - (m->integ >> (m->locked ? hp_leak : hp_leak - HP_SEARCH_FASTER));
				x = fxp_sat16(d + (((m->integ >> HP_SHIFT) * (int32_t)m->hp_gain) >> (12 - HP_SHIFT)));
			}
		}
		v = rx_condition(m, x, target, box, track_min, track_max);
		// Twice, TAPS apart: the last TAPS samples are in[at + 1 ..], oldest first, whatever at is
		if (!direct_rate) {
			m->in[at] = m->in[at + TAPS] = fxp_sat16(v);
			m->in_at = (uint8_t)at;
		}
		while (m->pos < den) {
			// (a row read backward is the mirror phase's row: the table is symmetric)
			int32_t y = direct_rate ? fxp_sat16(v) :
				fxp_sat16(fxp_dot16_8(interp[PHASES - 1 - m->ph], &m->in[at + 1]) >> 14);
			unsigned sa = m->sum_at, r = m->ph_r + ph_rstep;

#if AIR_SOFTMODEM_NXDN_RX
			if (m->fir) {
				m->sum[sa] = (int16_t)y;
				m->acc = nxdn_filter(m->sum, sa);
				m->sum_at = (uint8_t)(sa + 1 == NXDN_TAPS ? 0 : sa + 1);
			} else
#endif
			{
				m->acc += y - m->sum[sa];
				m->sum[sa] = (int16_t)y;
				m->sum_at = (uint8_t)(sa + 1 == box ? 0 : sa + 1);
			}
			int32_t filter_value = m->acc;
#if CONFIG_AIR_RX_ADAPT
			if (cc_fir)
				filter_value = cc_filter_sample((int16_t)y);
#endif
			filtered(m, filter_value, t_us - delay_us);
			m->pos = (uint16_t)(m->pos + m->step);
			m->ph = (uint8_t)(m->ph + ph_step);
			if (r >= den) {
				r -= den;
				m->ph++;
			}
			m->ph_r = (uint16_t)r;
		}
		m->pos = (uint16_t)(m->pos - den);
		m->ph = (uint8_t)(m->ph - PHASES);
		t_us += us_q;
		us_acc += us_r;
		if (us_acc >= m->rate_hz) {
			us_acc -= m->rate_hz;
			t_us++;
		}
	}
	m->t_next_us = t_us;
	flush(m);
}
