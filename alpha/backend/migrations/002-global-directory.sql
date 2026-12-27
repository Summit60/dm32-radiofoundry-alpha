-- SPDX-License-Identifier: MIT
-- Run only against a backed-up pre-directory schema.
CREATE TABLE approved_listings_next (
 id TEXT PRIMARY KEY,
 version TEXT NOT NULL,
 callsign TEXT NOT NULL,
 callsign_key TEXT NOT NULL,
 location_key TEXT NOT NULL,
 region_key TEXT NOT NULL,
 country TEXT NOT NULL CHECK(length(country) BETWEEN 1 AND 80),
 region TEXT NOT NULL,
 locality TEXT NOT NULL,
 rx_hz INTEGER NOT NULL,
 tx_hz INTEGER NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('FM','DMR','YSF','P25','NXDN')),
 lat REAL,
 lon REAL,
 access TEXT NOT NULL DEFAULT '',
 notes TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL
);
INSERT INTO approved_listings_next SELECT * FROM approved_listings;
DROP TABLE approved_listings;
ALTER TABLE approved_listings_next RENAME TO approved_listings;
CREATE INDEX IF NOT EXISTS listings_callsign ON approved_listings(callsign_key,id);
CREATE INDEX IF NOT EXISTS listings_location ON approved_listings(location_key,id);
CREATE INDEX IF NOT EXISTS listings_region ON approved_listings(region_key,id);
CREATE INDEX IF NOT EXISTS listings_frequency ON approved_listings(rx_hz,id);
CREATE INDEX IF NOT EXISTS listings_geo ON approved_listings(lat,lon);
