-- SPDX-License-Identifier: MIT
CREATE TABLE IF NOT EXISTS worldwide_listings (
 id TEXT PRIMARY KEY,
 version TEXT NOT NULL,
 callsign TEXT NOT NULL,
 callsign_key TEXT NOT NULL,
 location_key TEXT NOT NULL,
 region_key TEXT NOT NULL,
 country TEXT NOT NULL,
 region TEXT NOT NULL,
 locality TEXT NOT NULL,
 rx_hz INTEGER,
 tx_hz INTEGER,
 mode TEXT NOT NULL,
 lat REAL,
 lon REAL,
 access TEXT NOT NULL DEFAULT '',
 notes TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS worldwide_call ON worldwide_listings(callsign_key,id);
CREATE INDEX IF NOT EXISTS worldwide_location ON worldwide_listings(location_key,id);
CREATE INDEX IF NOT EXISTS worldwide_region ON worldwide_listings(region_key,id);
CREATE INDEX IF NOT EXISTS worldwide_frequency ON worldwide_listings(rx_hz,id);
CREATE INDEX IF NOT EXISTS worldwide_geo ON worldwide_listings(lat,lon);
