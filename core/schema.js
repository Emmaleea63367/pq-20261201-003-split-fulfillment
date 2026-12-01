export const sourceFormat=1;

export const tables=`
CREATE TABLE installation (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  format INTEGER NOT NULL,
  name TEXT NOT NULL,
  public TEXT NOT NULL,
  proof TEXT NOT NULL
) STRICT;

CREATE TABLE operators (
  id TEXT PRIMARY KEY,
  organization TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('security','dispatcher','inspector','auditor')),
  zone TEXT,
  disabled_at INTEGER
) STRICT;

CREATE TABLE profiles (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  zone TEXT NOT NULL,
  image TEXT NOT NULL,
  features TEXT NOT NULL,
  max_age INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  retired_at INTEGER,
  PRIMARY KEY(id,revision)
) STRICT;

CREATE UNIQUE INDEX profile_active ON profiles(id) WHERE retired_at IS NULL;

CREATE TABLE stations (
  id TEXT PRIMARY KEY,
  zone TEXT NOT NULL,
  profile TEXT NOT NULL,
  public TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity>0),
  enrolled_at INTEGER NOT NULL,
  retired_at INTEGER
) STRICT;

CREATE TABLE observations (
  station TEXT NOT NULL REFERENCES stations(id),
  counter INTEGER NOT NULL,
  boot TEXT NOT NULL,
  image TEXT NOT NULL,
  features TEXT NOT NULL,
  sensed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  digest TEXT NOT NULL,
  signed TEXT NOT NULL,
  PRIMARY KEY(station,counter)
) STRICT;

CREATE TABLE observation_batches (
  id TEXT PRIMARY KEY,
  zone TEXT NOT NULL,
  operator TEXT NOT NULL REFERENCES operators(id),
  digest TEXT NOT NULL,
  at INTEGER NOT NULL,
  result TEXT NOT NULL
) STRICT;
CREATE INDEX observation_batches_zone ON observation_batches(zone,id);

CREATE TABLE isolations (
  id TEXT PRIMARY KEY,
  station TEXT NOT NULL REFERENCES stations(id),
  reason TEXT NOT NULL,
  marker INTEGER NOT NULL,
  opened_at INTEGER NOT NULL,
  cleared_at INTEGER,
  cleared_counter INTEGER,
  reviewed_by TEXT REFERENCES operators(id)
) STRICT;

CREATE UNIQUE INDEX isolation_active ON isolations(station) WHERE cleared_at IS NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  zone TEXT NOT NULL,
  product TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity>0),
  purpose TEXT NOT NULL,
  due INTEGER NOT NULL,
  opened_at INTEGER NOT NULL,
  opened_by TEXT NOT NULL REFERENCES operators(id),
  confirmed_at INTEGER,
  confirmed_by TEXT REFERENCES operators(id),
  closed_at INTEGER
) STRICT;

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  station TEXT NOT NULL REFERENCES stations(id),
  profile TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  counter INTEGER NOT NULL,
  units INTEGER NOT NULL CHECK(units>0),
  reserved_at INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('held','dispatched','observed','review','released','completed')),
  reason TEXT,
  changed_at INTEGER NOT NULL,
  FOREIGN KEY(profile,profile_revision) REFERENCES profiles(id,revision),
  FOREIGN KEY(station,counter) REFERENCES observations(station,counter)
) STRICT;

CREATE UNIQUE INDEX order_active_reservation ON reservations(order_id)
  WHERE state IN ('held','dispatched','observed','review','completed');
CREATE INDEX station_reservations ON reservations(station,state,expires);

CREATE TABLE permits (
  reservation TEXT PRIMARY KEY REFERENCES reservations(id),
  digest TEXT NOT NULL,
  signed TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revocation_reason TEXT
) STRICT;

CREATE TABLE receipts (
  reservation TEXT PRIMARY KEY REFERENCES reservations(id),
  station TEXT NOT NULL,
  station_counter INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('produced','unused')),
  digest TEXT NOT NULL,
  signed TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  reviewed_by TEXT REFERENCES operators(id),
  review_reason TEXT,
  reviewed_at INTEGER
) STRICT;

CREATE TABLE journal (
  sequence INTEGER PRIMARY KEY,
  time INTEGER NOT NULL,
  operator TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  note TEXT NOT NULL,
  previous TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
CREATE INDEX journal_entity ON journal(entity,sequence);

CREATE TABLE operation_results (
  id TEXT PRIMARY KEY,
  operator TEXT NOT NULL,
  action TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  result TEXT NOT NULL
) STRICT;
`;
