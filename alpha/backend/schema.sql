-- SPDX-License-Identifier: MIT
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS approved_listings (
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
CREATE INDEX IF NOT EXISTS listings_callsign ON approved_listings(callsign_key,id);
CREATE INDEX IF NOT EXISTS listings_location ON approved_listings(location_key,id);
CREATE INDEX IF NOT EXISTS listings_region ON approved_listings(region_key,id);
CREATE INDEX IF NOT EXISTS listings_frequency ON approved_listings(rx_hz,id);
CREATE INDEX IF NOT EXISTS listings_geo ON approved_listings(lat,lon);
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
CREATE TABLE IF NOT EXISTS tickets (
 id TEXT PRIMARY KEY,
 request_id TEXT UNIQUE NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('add','fix','csv','coverage')),
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','rejected','changes_requested')),
 created TEXT NOT NULL,
 updated TEXT NOT NULL,
 email TEXT NOT NULL DEFAULT '',
 title TEXT NOT NULL,
 source TEXT NOT NULL,
 permission TEXT NOT NULL,
 payload TEXT NOT NULL,
 listing_id TEXT,
 listing_version TEXT,
 before_json TEXT,
 reviewer_note TEXT NOT NULL DEFAULT '',
 attachment_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tickets_queue ON tickets(state,created DESC,id);
CREATE TABLE IF NOT EXISTS attachments (
 ticket_id TEXT PRIMARY KEY REFERENCES tickets(id),
 filename TEXT NOT NULL,
 bytes INTEGER NOT NULL,
 sha256 TEXT NOT NULL,
 csv TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 ticket_id TEXT NOT NULL REFERENCES tickets(id),
 state TEXT NOT NULL,
 note TEXT NOT NULL,
 created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ticket ON review_events(ticket_id,id);
CREATE TABLE IF NOT EXISTS limits (
 bucket TEXT PRIMARY KEY,
 day TEXT NOT NULL,
 count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS limits_day ON limits(day);
CREATE TRIGGER IF NOT EXISTS ticket_ceiling BEFORE INSERT ON tickets
WHEN (SELECT count(*) FROM tickets)>=5000
BEGIN SELECT RAISE(ABORT,'ticket storage ceiling reached'); END;
CREATE TRIGGER IF NOT EXISTS attachment_ceiling BEFORE INSERT ON attachments
WHEN (SELECT count(*) FROM attachments)>=1000
 OR (SELECT coalesce(sum(bytes),0) FROM attachments)+NEW.bytes>33554432
BEGIN SELECT RAISE(ABORT,'attachment storage ceiling reached'); END;

