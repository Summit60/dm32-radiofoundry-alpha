#ifndef RFOUNDRY_P25_RX_PROFILES_H
#define RFOUNDRY_P25_RX_PROFILES_H

#include <stdint.h>

// Q14 eight-tap alternatives derived from the measured DM32 discriminator
// inverse. Profile zero means the actual board descriptor. Profile one is flat.
// Each remaining profile has unity DC gain and a sum of magnitudes below 65536.
#define P25_RX_EQ_PROFILES 7u
// Native 24 kHz sample-domain filters, Q14 with exact unity DC gain.
static const int16_t p25_native24_eq[5][5] = {
	{ 0, -512, 17408, -512, 0 },
	{ 0, -1024, 18432, -1024, 0 },
	{ 256, -1792, 19456, -1792, 256 },
	{ 0, 512, 15360, 512, 0 },
	{ 512, 2048, 11264, 2048, 512 },
};
static const int16_t p25_rx_eq_profiles[P25_RX_EQ_PROFILES - 2u][8] = {
	{ -356, 1146, -3866, 21376, -1892, 27, 171, -222 }, // half inverse
	{ -533, 1718, -5799, 23870, -2838, 40, 256, -330 }, // 75% inverse
	{ -889, 2864, -9665, 28862, -4730, 68, 428, -554 }, // 125% inverse
	{ -1066, 3436, -11598, 31357, -5676, 81, 513, -663 }, // 150% inverse
	{ 97, -800, 2812, 12166, 2812, -800, 97, 0 }, // mild 3 kHz low pass
};

#endif
