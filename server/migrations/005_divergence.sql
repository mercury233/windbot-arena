CREATE TABLE IF NOT EXISTS divergence_pairs (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    matchup_id INTEGER NOT NULL REFERENCES matchups(id) ON DELETE CASCADE,
    outcome TEXT NOT NULL,
    detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS divergence_run ON divergence_pairs(run_id, id);
CREATE INDEX divergence_summary ON divergence_pairs (
    run_id, matchup_id, outcome,
    json_extract(detail, '$.winners[0]'), json_extract(detail, '$.winners[1]')
);

CREATE TABLE IF NOT EXISTS divergence_replays (
    pair_id INTEGER NOT NULL REFERENCES divergence_pairs(id) ON DELETE CASCADE,
    version TEXT NOT NULL CHECK (version IN ('current', 'old')),
    replay BLOB NOT NULL,
    PRIMARY KEY (pair_id, version)
);
