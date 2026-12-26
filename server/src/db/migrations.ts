/**
 * Versioned, forward-only schema migrations (NFR 7.5).
 *
 * Rules for contributors:
 *  - Never edit a migration that has shipped in a release. Add a new one.
 *  - Versions must be strictly increasing integers.
 *  - Each migration runs inside a transaction together with its bookkeeping row.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
      CREATE TABLE users (
        id             INTEGER PRIMARY KEY,
        username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash  TEXT NOT NULL,
        role           TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
        failed_logins  INTEGER NOT NULL DEFAULT 0,
        locked_until   INTEGER,
        last_login_at  INTEGER,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      CREATE TABLE sessions (
        id            TEXT PRIMARY KEY,          -- sha256 of the cookie token, never the token itself
        user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at    INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL,
        ip            TEXT,
        user_agent    TEXT
      );
      CREATE INDEX sessions_user ON sessions(user_id);

      CREATE TABLE settings (
        key    TEXT PRIMARY KEY,
        value  TEXT NOT NULL
      );

      CREATE TABLE audit_log (
        id       INTEGER PRIMARY KEY,
        ts       INTEGER NOT NULL,
        actor    TEXT,
        ip       TEXT,
        action   TEXT NOT NULL,
        target   TEXT,
        outcome  TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'info')),
        details  TEXT
      );
      CREATE INDEX audit_ts ON audit_log(ts);
      CREATE INDEX audit_action ON audit_log(action);
    `,
  },
  {
    version: 2,
    name: 'apps',
    sql: `
      CREATE TABLE apps (
        id               INTEGER PRIMARY KEY,
        name             TEXT NOT NULL UNIQUE,
        spec             TEXT NOT NULL,          -- JSON AppSpec (no secrets)
        env_sealed       TEXT,                   -- AES-256-GCM sealed JSON of env vars
        created_at       INTEGER NOT NULL,
        updated_at       INTEGER NOT NULL,
        last_applied_at  INTEGER,
        last_error       TEXT
      );
    `,
  },
  {
    version: 3,
    name: 'sites',
    sql: `
      CREATE TABLE sites (
        id          INTEGER PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        spec        TEXT NOT NULL,              -- JSON SiteSpec
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        last_error  TEXT
      );
    `,
  },
  {
    version: 4,
    name: 'backups',
    sql: `
      CREATE TABLE backup_destinations (
        id                INTEGER PRIMARY KEY,
        name              TEXT NOT NULL UNIQUE,
        target            TEXT NOT NULL,         -- JSON S3Target (no secrets)
        secrets_sealed    TEXT NOT NULL,         -- AES-256-GCM sealed {accessKeyId, secretAccessKey}
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        last_test_at      INTEGER,
        last_test_ok      INTEGER,
        last_test_message TEXT
      );

      CREATE TABLE backup_plans (
        id            INTEGER PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE,
        enabled       INTEGER NOT NULL DEFAULT 1,
        spec          TEXT NOT NULL,             -- JSON PlanSpec (sources, schedule, retention, destination)
        mongo_sealed  TEXT,                      -- sealed JSON {sourceName: connection string}
        next_run_at   INTEGER,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );

      -- History is kept when a plan is deleted, so there is no foreign key.
      CREATE TABLE backup_runs (
        id           INTEGER PRIMARY KEY,
        plan         TEXT NOT NULL,
        kind         TEXT NOT NULL CHECK (kind IN ('backup', 'restore', 'verify')),
        trigger      TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule')),
        job_id       TEXT,
        status       TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
        started_at   INTEGER NOT NULL,
        finished_at  INTEGER,
        artifact     TEXT,
        size_bytes   INTEGER,
        step         TEXT,
        message      TEXT,
        result       TEXT,
        actor        TEXT
      );
      CREATE INDEX backup_runs_plan ON backup_runs(plan, started_at);
      CREATE INDEX backup_runs_status ON backup_runs(status);
    `,
  },
  {
    version: 5,
    name: 'mongo-connections',
    sql: `
      CREATE TABLE mongo_connections (
        id          INTEGER PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        uri_sealed  TEXT NOT NULL,              -- AES-256-GCM sealed connection string (holds the password)
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        last_ok_at  INTEGER,
        last_error  TEXT
      );
    `,
  },
  {
    version: 6,
    name: 'git-deployments',
    sql: `
      CREATE TABLE app_deploys (
        app            TEXT PRIMARY KEY,
        settings       TEXT NOT NULL,              -- JSON BuildSettings
        key_sealed     TEXT NOT NULL,              -- AES-256-GCM sealed private deploy key
        public_key     TEXT NOT NULL,
        hook_id        TEXT NOT NULL UNIQUE,
        secret_sealed  TEXT NOT NULL,              -- AES-256-GCM sealed webhook secret
        auto           INTEGER NOT NULL DEFAULT 1,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      CREATE TABLE deployments (
        id           INTEGER PRIMARY KEY,
        app          TEXT NOT NULL,
        trigger      TEXT NOT NULL CHECK (trigger IN ('manual', 'webhook', 'rollback')),
        job_id       TEXT,
        status       TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'rolled_back')),
        release      TEXT,
        commit_sha   TEXT,
        subject      TEXT,
        step         TEXT,
        message      TEXT,
        log          TEXT,
        actor        TEXT,
        started_at   INTEGER NOT NULL,
        finished_at  INTEGER
      );
      CREATE INDEX deployments_app ON deployments(app, id);
    `,
  },
  {
    version: 7,
    name: 'site-deployments',
    // app_deploys and deployments also hold static sites, under the name "site:<name>".
    sql: `
      ALTER TABLE app_deploys ADD COLUMN env_sealed TEXT;       -- sealed JSON of a site's build variables
      ALTER TABLE app_deploys ADD COLUMN deployed_at INTEGER;   -- last successful deployment
    `,
  },
];
