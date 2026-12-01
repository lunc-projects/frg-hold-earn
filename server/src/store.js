// ─────────────────────────────────────────────────────────────
// FRG Hold & Earn — storage module (SQLite, via node:sqlite).
// All money values are TEXT holding integer 6-decimal base units, so
// no float rounding ever touches a balance. Currency is table-scoped:
// - snapshots / balance_samples hold FRG balances (the held asset);
// - day_pools / accruals / payments hold base-reward amounts in the
//   LIVE reward asset: FRG→USTC in the one-time legacy conversion
//   (migration #1), then USTC→FRG in migration #2 (owner ruling
//   2026-11-05: holders earn FRG). The reward_currency_migrations
//   table is the ordered record of both switches; day_pools.pool
//   records the day's POT (see engine.js pot model);
// - nft_* ledgers remain FRG throughout (separate bonus mechanic).
// One store = one SQLite file. Production MUST NOT use a local file:
// Railway's filesystem is ephemeral and a claims ledger wiped on
// redeploy would double-pay. See README "Production storage TODO"
// (Upstash Redis via UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).
// This module is the seam: the server only talks to these methods, so
// swapping the backend later does not touch the earnings logic.
// ─────────────────────────────────────────────────────────────
import { DatabaseSync } from 'node:sqlite';
import { isValidTerraAddress, isValidTerraContractAddress } from './engine.js';
import { FRG_TOKEN } from './assets.js';

// ── One-time catch-up credit (owner ruling, 2026-11-15) ──────
// The frozen-split-cutoff incident (see cutoff-self-restart
// tests): the split deadline froze at 2026-11-07T13:00:41Z, so
// the daily builds for Nov 8–15 counted only the 8 wallets
// registered before it. The 6 wallets below were registered,
// held FRG, and were excluded from all 8 runs; the amounts are
// their estimated pro-rata shares of the pots actually paid in
// that window (he-catchup-table-2026-11-15.txt — estimates from
// live balances, the right size, not exact to the micro). The
// owner's ruling: "Just auto credit — then when they come to
// claim they get extra." So each amount lands in the base
// accrual ledger as a distinct 'catchup-2026-11-15' row and
// pays out through the holders' normal Collect, on top of
// whatever they normally accrued — no sends, no admin action.
// Excluded by design: the payout wallet's own circular share
// and kur3 (held 0 FRG — nothing was owed at its balance).
// Amounts are FRG base units (6 decimals), as everywhere here.
export const CATCHUP_CREDIT_DAY = '2026-11-15';
export const CATCHUP_CREDIT_KIND = 'catchup-2026-11-15';
export const CATCHUP_CREDIT_2026_11_15 = [
  ['terra1a9see2df2w8wh8hsty0y6gw9tkamlkzah8kd74', '1422720000'], // 1,422.72 FRG
  ['terra1mmkq4pv75yc867ug4ax04jwkw36g3eky2t7uey', '1328550000'], // 1,328.55 FRG
  ['terra10juwukwg2fsvvw8zxx4v09lzvf0zx4wkf3czuq', '1199250000'], // 1,199.25 FRG
  ['terra1n5qj93jw56wsym0yp2kpll2ydlpa5c8a0dvej6', '1073570000'], // 1,073.57 FRG
  ['terra1zdnanxgsyy8zqpmy3dfgges4xlzdskqsrx6nm3', '902190000'],  //   902.19 FRG
  ['terra192ug0uwdzyxq9nnqa0xugesztx5ecqwkqzj72m', '483210000'],  //   483.21 FRG
]; // total 6,409,490,000 base units = 6,409.49 FRG

// ── One-time catch-up credit, day 2 (owner ruling, 2026-11-16) ──
// The cutoff fix deployed Nov 15 at 19:06 ET, but the daily run
// for day 2026-11-16 fired at 19:00 ET (00:00 UTC) — 6 minutes
// BEFORE the fix — so it ran the old frozen-cutoff code one last
// time and paid the same 8 wallets (pot 1,373.98362 FRG). The
// same 6 wallets were missed again for that one day. The amounts
// below are their estimated pro-rata shares of the Nov 16 pot
// actually split (he-catchup-nov16-table-2026-11-16.txt — the
// paid 8 weighted by their run-record balances, the missed 6 by
// live balances read 2026-11-16, the payout wallet's estimated
// run-time balance in the weight only, exactly as in round 1).
// Same mechanism, new rows: day '2026-11-16', kind
// 'catchup-2026-11-16', its own applied flag — the Nov 15 rows
// and flag above are untouched. Excluded by design, as before:
// the 8 wallets the Nov 16 run paid, the payout wallet's own
// circular share, and kur3 (held 0 FRG — share is 0).
// Amounts are FRG base units (6 decimals), as everywhere here.
export const CATCHUP2_CREDIT_DAY = '2026-11-16';
export const CATCHUP2_CREDIT_KIND = 'catchup-2026-11-16';
export const CATCHUP_CREDIT_2026_11_16 = [
  ['terra1a9see2df2w8wh8hsty0y6gw9tkamlkzah8kd74', '192719711'], // 192.719711 FRG
  ['terra1mmkq4pv75yc867ug4ax04jwkw36g3eky2t7uey', '179964023'], // 179.964023 FRG
  ['terra10juwukwg2fsvvw8zxx4v09lzvf0zx4wkf3czuq', '162448441'], // 162.448441 FRG
  ['terra1n5qj93jw56wsym0yp2kpll2ydlpa5c8a0dvej6', '145424534'], // 145.424534 FRG
  ['terra1zdnanxgsyy8zqpmy3dfgges4xlzdskqsrx6nm3', '122209240'], // 122.209240 FRG
  ['terra192ug0uwdzyxq9nnqa0xugesztx5ecqwkqzj72m', '65454602'],  //  65.454602 FRG
]; // total 868,220,551 base units = 868.220551 FRG

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS wallets(
      address TEXT PRIMARY KEY, referrer TEXT, registered_at INTEGER);
    -- Per-day participation (owner's pot model, 2026-11-05): a row
    -- means "this wallet registered for THIS day's round". The
    -- wallets table above is the permanent first-touch referral
    -- binding; this table is the daily action — a wallet must
    -- register again every day to be in that day's pot split.
    CREATE TABLE IF NOT EXISTS day_registrations(
      day TEXT, wallet TEXT, registered_at INTEGER,
      PRIMARY KEY(day, wallet));
    -- Paste registrations (owner's final model, 2026-11-05): one
    -- row per wallet. Registration is ONE-TIME and PERMANENT —
    -- a payout run includes every wallet in this table, however
    -- long ago it pasted (registered_at is bookkeeping only).
    -- The only removal: the minimum-holding rule at a payout
    -- build deletes the row of a wallet below the limit.
    CREATE TABLE IF NOT EXISTS registrations(
      wallet TEXT PRIMARY KEY, registered_at INTEGER);
    -- Owner-pressed payout runs: one record per day, written when
    -- the owner presses the payout button. The record is the audit
    -- trail of the run: registrations counted, the pot
    -- (column cap_base), the payout amount in micro-USD (column
    -- cap_usd_micro, legacy column names kept for schema
    -- compatibility), total split (column total_owed), total
    -- paid, shortfall, and the per-wallet detail (JSON).
    -- Re-presses update the same record; payments themselves
    -- live in the payments table and net against accruals, so a
    -- re-press can never double-pay.
    CREATE TABLE IF NOT EXISTS payout_runs(
      day TEXT PRIMARY KEY, status TEXT, pressed_at INTEGER,
      window_start INTEGER, window_end INTEGER, registered_count INTEGER,
      total_owed TEXT, cap_base TEXT, cap_usd_micro TEXT,
      total_paid TEXT, shortfall TEXT, detail TEXT);
    CREATE TABLE IF NOT EXISTS snapshots(
      day TEXT, wallet TEXT, balance TEXT,
      PRIMARY KEY(day, wallet));
    CREATE TABLE IF NOT EXISTS day_pools(
      day TEXT PRIMARY KEY, pool TEXT);
    CREATE TABLE IF NOT EXISTS accruals(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT, wallet TEXT, kind TEXT, amount TEXT,
      UNIQUE(day, wallet, kind));
    CREATE TABLE IF NOT EXISTS payments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet TEXT, amount TEXT, status TEXT, txhash TEXT, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS settings(
      key TEXT PRIMARY KEY, value TEXT);
    -- Hourly balance samples (accuracy upgrade, 2026-10-25): one FRG
    -- balance reading per registered wallet per UTC hour. A day's
    -- snapshot splits the pool on each wallet's AVERAGE sampled
    -- balance for the day, not a single moment's reading.
    CREATE TABLE IF NOT EXISTS balance_samples(
      day TEXT, wallet TEXT, hour INTEGER, balance TEXT,
      PRIMARY KEY(day, wallet, hour));
    -- NFT bonus section (separate from base rewards by design):
    -- nft_days/nft_snapshots/nft_accruals mirror the base snapshot
    -- ledger but NEVER mix into it — base Collect must never pay NFT
    -- bonuses, and NFT bonus Collect must never pay base shares.
    CREATE TABLE IF NOT EXISTS nft_days(day TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS nft_snapshots(
      day TEXT, wallet TEXT, nft_count INTEGER,
      PRIMARY KEY(day, wallet));
    CREATE TABLE IF NOT EXISTS nft_accruals(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT, wallet TEXT, amount TEXT,
      UNIQUE(day, wallet));
    CREATE TABLE IF NOT EXISTS nft_payments(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet TEXT, amount TEXT, status TEXT, txhash TEXT, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS nft_pool_events(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      amount TEXT, note TEXT, txhash TEXT UNIQUE, created_at INTEGER);
    -- One-time USTC conversion audit tables. The archive preserves a
    -- verbatim copy of every pre-conversion base accrual row before
    -- the active accrual ledger is cleared; the migration table is
    -- both the run record and the flag that prevents a second run.
    CREATE TABLE IF NOT EXISTS legacy_frg_accruals(
      legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_id INTEGER, day TEXT, wallet TEXT, kind TEXT, amount TEXT,
      archived_at INTEGER, migration_id INTEGER);
    -- Migration #2's archive (USTC -> FRG, 2026-11-05): same shape,
    -- separate table so each archive's denomination is unambiguous
    -- from its table alone.
    CREATE TABLE IF NOT EXISTS legacy_ustc_accruals(
      legacy_id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_id INTEGER, day TEXT, wallet TEXT, kind TEXT, amount TEXT,
      archived_at INTEGER, migration_id INTEGER);
    CREATE TABLE IF NOT EXISTS reward_currency_migrations(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_symbol TEXT, to_symbol TEXT, to_denom TEXT,
      archived_rows INTEGER, archived_amount TEXT,
      archived_unpaid_amount TEXT, legacy_daily_pool TEXT,
      migrated_at INTEGER);
  `);
  // Defaults (only when never set): daily POT 0, affiliate rate
  // 10%. Pot 0 is the deliberate safe landing: nothing accrues
  // until the owner sets the pot amount (engine.js pot model).
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              VALUES('daily_pool', '0'), ('affiliate_rate_bps', '1000')`).run();
  // Final-model defaults (owner, 2026-11-05): TWO separate
  // numbers. (1) The DAILY PAYOUT AMOUNT — the specific amount set
  // to be split each day — ships at the owner's current value,
  // $0.50 (micro-USD) total across all holders; a value previously
  // stored under the legacy 'daily_cap_usd_micro' key (the same
  // $0.50 from the tier build) is carried over first. (2) The
  // DAILY HARD LIMIT ships at 2,000 FRG (base units) — an absolute
  // ceiling only, never a target.
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              SELECT 'daily_payout_usd_micro', value FROM settings
              WHERE key = 'daily_cap_usd_micro'`).run();
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              VALUES('daily_payout_usd_micro', '500000'),
                    ('daily_limit_base', '2000000000')`).run();
  // MINIMUM HOLDING for registration (owner rule, 2026-11-05):
  // a registered wallet whose balance at a payout build falls
  // BELOW this limit is removed from registration entirely.
  // *** PLACEHOLDER DEFAULT: 100 FRG (100,000,000 base units) ***
  // This is NOT the owner's chosen number — he picks it next.
  // It only takes effect when he sets the real value via the
  // admin endpoint; until then it is the shipped placeholder.
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              VALUES('min_holding_base', '100000000')`).run();
  // SPLIT COUNTDOWN TIMER (owner, 2026-11-05): the round deadline
  // in epoch milliseconds. 0 = no timer set (the page shows no
  // clock and payout builds count every registered wallet, as
  // before). When set, a payout build counts only wallets whose
  // registration timestamp is AT/BEFORE the deadline; later
  // registrations stay registered for the NEXT split.
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              VALUES('split_deadline_ms', '0')`).run();
  // NFT defaults (only when never set): no collection configured
  // (bonus holdings read as zero), mint cost 0, threshold 0 (unset),
  // supply cap 0 (unlimited), no bonus pool wallet (bonus payouts
  // blocked until set), pool funded 0. Per-type bonus rates ship at
  // the owner-decided mirror of the old FRG app (2026-10-28):
  // Bonus 4, Common 50, Uncommon 100 FRG/day, in 6-decimal base
  // units — INSERT OR IGNORE, so an admin-changed rate is never
  // reset by a restart. ('nft_bonus_per_nft' is the retired flat
  // rate; the row is left in place on older databases, unused.)
  db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES
              ('nft_collection', ''), ('nft_collections', '[]'),
              ('nft_excluded_wallets', '[]'),
              ('nft_mint_cost', '0'),
              ('nft_bonus_per_nft', '0'), ('nft_threshold', '0'),
              ('nft_supply_cap', '0'), ('nft_bonus_pool_wallet', ''),
              ('nft_bonus_pool_funded', '0'),
              ('nft_bonus_rate_bonus', '4000000'),
              ('nft_bonus_rate_common', '50000000'),
              ('nft_bonus_rate_uncommon', '100000000')`).run();
  // ZOMBIE bonus defaults (owner order, 2026-12-01): the Lunc
  // Zombies-Commandos collection is connected from the start (its
  // holdings are counted and displayed), and its flat per-NFT rate
  // ships at 0 — Commandos accrue NOTHING until the owner sets the
  // rate. INSERT OR IGNORE, so an admin change is never reset.
  db.prepare(`INSERT OR IGNORE INTO settings(key, value) VALUES
              ('nft_zombie_collection', 'terra1j7h8v7sdppru5gl67y05h2jvh5xa0g9rmylfs8vf7xaa8l8anwxqmh0aew'),
              ('nft_zombie_rate', '0')`).run();
  // Per-type snapshot counts (2026-10-29): nft_snapshots gains one
  // column per bonus type. Rows written before this upgrade keep
  // their exact nft_count total and read 0 per type — their type
  // split was never read, and 0 is the honest record of that.
  // count_zombie (2026-12-01): the holder's Lunc Zombies-Commandos
  // count for the day, same honest-0 rule for older rows.
  {
    const cols = db.prepare(`PRAGMA table_info(nft_snapshots)`).all().map((r) => r.name);
    for (const col of ['count_bonus', 'count_common', 'count_uncommon', 'count_zombie']) {
      if (!cols.includes(col)) {
        db.exec(`ALTER TABLE nft_snapshots ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }

  const q = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  // ── One-time FRG -> USTC base-reward migration ──────────────────
  // Runs on the first openStore() under the USTC code. Exact rule:
  // 1. EVERY row then present in the base `accruals` table (kinds
  //    'share' and 'bonus') is copied verbatim to
  //    `legacy_frg_accruals`, tagged with this migration's id.
  // 2. The copied rows are then removed from active `accruals`, so
  //    their FRG-denominated value can never be claimed as USTC.
  //    Historical `payments` rows are not rewritten; unpaid legacy
  //    earnings are computed as accrued - (pending + confirmed paid)
  //    per wallet, floored at zero, and recorded in the migration row.
  // 3. The legacy numeric daily-pool setting is recorded and reset
  //    to 0: an old "100 FRG/day" value must never be silently
  //    reinterpreted as "100 USTC/day". The owner sets a new USTC/day
  //    pool deliberately after the conversion.
  // 4. NFT tables are deliberately untouched (separate FRG mechanic).
  // The reward_currency_migrations row is the guard: if one exists,
  // this function is a no-op, including on later restarts and after
  // new USTC accruals have been recorded.
  function runLegacyFrgRewardMigration() {
    const existing = q(`SELECT * FROM reward_currency_migrations ORDER BY id ASC LIMIT 1`);
    if (existing) return existing;

    const accrualRows = all(`SELECT * FROM accruals ORDER BY id`);
    const accruedByWallet = new Map();
    let archivedAmount = 0n;
    for (const row of accrualRows) {
      const amount = BigInt(row.amount);
      archivedAmount += amount;
      accruedByWallet.set(row.wallet, (accruedByWallet.get(row.wallet) || 0n) + amount);
    }
    const paidByWallet = new Map();
    for (const row of all(
      `SELECT wallet, amount FROM payments WHERE status IN ('pending', 'confirmed')`)) {
      paidByWallet.set(row.wallet, (paidByWallet.get(row.wallet) || 0n) + BigInt(row.amount));
    }
    let archivedUnpaidAmount = 0n;
    for (const [wallet, accrued] of accruedByWallet) {
      const unpaid = accrued - (paidByWallet.get(wallet) || 0n);
      if (unpaid > 0n) archivedUnpaidAmount += unpaid;
    }
    const poolRow = q(`SELECT value FROM settings WHERE key = 'daily_pool'`);
    const legacyDailyPool = BigInt(poolRow?.value ?? '0');
    const migratedAt = Date.now();

    try {
      db.exec('BEGIN');
      const inserted = run(
        `INSERT INTO reward_currency_migrations(
           from_symbol, to_symbol, to_denom, archived_rows, archived_amount,
           archived_unpaid_amount, legacy_daily_pool, migrated_at)
         VALUES('FRG', 'USTC', 'uusd', ?, ?, ?, ?, ?)`,
        accrualRows.length, String(archivedAmount), String(archivedUnpaidAmount),
        String(legacyDailyPool), migratedAt);
      const migrationId = Number(inserted.lastInsertRowid);
      for (const row of accrualRows) {
        run(
          `INSERT INTO legacy_frg_accruals(
             original_id, day, wallet, kind, amount, archived_at, migration_id)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
          row.id, row.day, row.wallet, row.kind, row.amount, migratedAt, migrationId);
      }
      run(`DELETE FROM accruals`);
      run(`INSERT INTO settings(key, value) VALUES('daily_pool', '0')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      run(`INSERT INTO settings(key, value) VALUES('reward_denom', 'uusd')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      run(`INSERT INTO settings(key, value) VALUES('reward_symbol', 'USTC')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      db.exec('COMMIT');
      return q(`SELECT * FROM reward_currency_migrations WHERE id = ?`, migrationId);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
  // ── Migration #2: USTC -> FRG base-reward switch (2026-11-05) ──
  // Owner ruling: holders earn FRG now; USTC stays a dormant future
  // option (it drives validator delegation). Modeled exactly on
  // migration #1, in reverse:
  // 1. EVERY row then present in the active base `accruals` table
  //    (USTC-denominated) is copied verbatim to
  //    `legacy_ustc_accruals`, tagged with this migration's id, then
  //    removed from the active ledger, so USTC value can never be
  //    claimed as FRG. Unpaid amounts are computed with migration
  //    #1's netting rule and recorded.
  // 2. The numeric daily-pot value is recorded and
  //    reset to 0: a USTC/day pot must never be silently
  //    reinterpreted as an FRG/day pot. The owner sets the FRG
  //    pot amount deliberately after the switch.
  // 3. Settings reward_denom / reward_symbol are rewritten to the
  //    FRG descriptor (denom = the CW20 contract address). These
  //    settings are OPERATIVE: server.js resolves the live reward
  //    asset from reward_symbol via assets.js.
  // 4. NFT tables are deliberately untouched (separate FRG mechanic).
  // Guard: a reward_currency_migrations row with from USTC / to FRG
  // is this migration's record; if one exists, this is a no-op.
  // Migration #1's row and archive are never altered.
  function runUstcToFrgRewardMigration() {
    const existing = q(
      `SELECT * FROM reward_currency_migrations
        WHERE from_symbol = 'USTC' AND to_symbol = 'FRG' ORDER BY id ASC LIMIT 1`);
    if (existing) return existing;

    const accrualRows = all(`SELECT * FROM accruals ORDER BY id`);
    const accruedByWallet = new Map();
    let archivedAmount = 0n;
    for (const row of accrualRows) {
      const amount = BigInt(row.amount);
      archivedAmount += amount;
      accruedByWallet.set(row.wallet, (accruedByWallet.get(row.wallet) || 0n) + amount);
    }
    const paidByWallet = new Map();
    for (const row of all(
      `SELECT wallet, amount FROM payments WHERE status IN ('pending', 'confirmed')`)) {
      paidByWallet.set(row.wallet, (paidByWallet.get(row.wallet) || 0n) + BigInt(row.amount));
    }
    let archivedUnpaidAmount = 0n;
    for (const [wallet, accrued] of accruedByWallet) {
      const unpaid = accrued - (paidByWallet.get(wallet) || 0n);
      if (unpaid > 0n) archivedUnpaidAmount += unpaid;
    }
    const poolRow = q(`SELECT value FROM settings WHERE key = 'daily_pool'`);
    const legacyDailyPool = BigInt(poolRow?.value ?? '0');
    const migratedAt = Date.now();

    try {
      db.exec('BEGIN');
      const inserted = run(
        `INSERT INTO reward_currency_migrations(
           from_symbol, to_symbol, to_denom, archived_rows, archived_amount,
           archived_unpaid_amount, legacy_daily_pool, migrated_at)
         VALUES('USTC', 'FRG', ?, ?, ?, ?, ?, ?)`,
        FRG_TOKEN,
        accrualRows.length, String(archivedAmount), String(archivedUnpaidAmount),
        String(legacyDailyPool), migratedAt);
      const migrationId = Number(inserted.lastInsertRowid);
      for (const row of accrualRows) {
        run(
          `INSERT INTO legacy_ustc_accruals(
             original_id, day, wallet, kind, amount, archived_at, migration_id)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
          row.id, row.day, row.wallet, row.kind, row.amount, migratedAt, migrationId);
      }
      run(`DELETE FROM accruals`);
      run(`INSERT INTO settings(key, value) VALUES('daily_pool', '0')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      run(`INSERT INTO settings(key, value) VALUES('reward_denom', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          FRG_TOKEN);
      run(`INSERT INTO settings(key, value) VALUES('reward_symbol', 'FRG')
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      db.exec('COMMIT');
      return q(`SELECT * FROM reward_currency_migrations WHERE id = ?`, migrationId);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }

  // ── One-time catch-up credit application ───────────────────
  // Runs on openStore, AFTER both currency migrations (the
  // ledger must already be FRG-denominated — migration #2 wipes
  // active accruals, so a credit landed before it would be
  // archived away). Three guards, in order:
  // 1. APPLIED FLAG: settings 'catchup_2026_11_15_applied_at'.
  //    Set inside the same transaction as the credit rows; a
  //    store that carries it never credits again, across any
  //    number of restarts and redeploys.
  // 2. INCIDENT GATE: the credit repairs THIS store's frozen-
  //    cutoff runs, so it applies only when the books actually
  //    contain a recorded payout run from the incident window
  //    (2026-11-08 .. 2026-11-15). A fresh store — a new install,
  //    a test fixture — has no missed wallets and must never
  //    mint claimable value out of nowhere. (The flag is NOT set
  //    when the gate fails; the check simply re-runs next open.)
  // 3. INSERT OR IGNORE over UNIQUE(day, wallet, kind): even if
  //    the flag were lost, re-applying inserts nothing — the
  //    amounts can never double.
  // The credit is held against the ADDRESS, registered or not:
  // Collect has no registration gate, so a listed wallet that
  // was deregistered (or never re-pasted) still receives its
  // credit the first time it claims.
  function applyCatchupCredit20261115() {
    const flag = q(`SELECT value FROM settings WHERE key = 'catchup_2026_11_15_applied_at'`);
    if (flag) return { applied: false, reason: 'already-applied' };
    const incidentRun = q(
      `SELECT day FROM payout_runs WHERE day >= '2026-11-08' AND day <= '2026-11-15'
        ORDER BY day ASC LIMIT 1`);
    if (!incidentRun) return { applied: false, reason: 'no-incident-run' };
    try {
      db.exec('BEGIN');
      for (const [wallet, amount] of CATCHUP_CREDIT_2026_11_15) {
        run(`INSERT OR IGNORE INTO accruals(day, wallet, kind, amount) VALUES(?, ?, ?, ?)`,
            CATCHUP_CREDIT_DAY, wallet, CATCHUP_CREDIT_KIND, amount);
      }
      run(`INSERT INTO settings(key, value) VALUES('catchup_2026_11_15_applied_at', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          String(Date.now()));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
    return { applied: true };
  }

  // ── One-time catch-up credit application, day 2 ────────────
  // Identical guards to round 1, independent state: its own
  // applied flag ('catchup_2026_11_16_applied_at'), its own
  // incident gate (the books must contain the recorded payout
  // run for day 2026-11-16 — the run that fired 6 minutes before
  // the cutoff fix deployed), and INSERT OR IGNORE over
  // UNIQUE(day, wallet, kind) with the distinct kind
  // 'catchup-2026-11-16', so it can never double-credit and can
  // never disturb the Nov 15 rows. Runs right after round 1.
  function applyCatchupCredit20261116() {
    const flag = q(`SELECT value FROM settings WHERE key = 'catchup_2026_11_16_applied_at'`);
    if (flag) return { applied: false, reason: 'already-applied' };
    const incidentRun = q(
      `SELECT day FROM payout_runs WHERE day = '2026-11-16' LIMIT 1`);
    if (!incidentRun) return { applied: false, reason: 'no-incident-run' };
    try {
      db.exec('BEGIN');
      for (const [wallet, amount] of CATCHUP_CREDIT_2026_11_16) {
        run(`INSERT OR IGNORE INTO accruals(day, wallet, kind, amount) VALUES(?, ?, ?, ?)`,
            CATCHUP2_CREDIT_DAY, wallet, CATCHUP2_CREDIT_KIND, amount);
      }
      run(`INSERT INTO settings(key, value) VALUES('catchup_2026_11_16_applied_at', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          String(Date.now()));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
    return { applied: true };
  }

  runLegacyFrgRewardMigration();
  db.prepare(`INSERT OR IGNORE INTO settings(key, value)
              VALUES('reward_denom', 'uusd'), ('reward_symbol', 'USTC')`).run();
  runUstcToFrgRewardMigration();
  applyCatchupCredit20261115();
  applyCatchupCredit20261116();

  return {
    db,

    // --- Registration: first-touch wins, binding immutable ---
    // Returns { address, referrer, created }. A second registration for
    // the same wallet returns the ORIGINAL binding unchanged, even if
    // the caller passes a different (or first-time) referrer.
    registerWallet(address, referrer) {
      const existing = q(`SELECT * FROM wallets WHERE address = ?`, address);
      if (existing) return { address, referrer: existing.referrer, created: false };
      run(`INSERT INTO wallets(address, referrer, registered_at) VALUES(?, ?, ?)`,
          address, referrer || null, Date.now());
      return { address, referrer: referrer || null, created: true };
    },
    getWallet(address) {
      return q(`SELECT * FROM wallets WHERE address = ?`, address) || null;
    },
    walletCount() {
      return q(`SELECT COUNT(*) AS n FROM wallets`).n;
    },
    allWallets() {
      return all(`SELECT address, referrer FROM wallets ORDER BY address`);
    },

    // --- Settings ---
    // daily_pool is the DAILY POT (engine.js pot model): the FRG
    // amount that empties to the day's registered wallets at the
    // end of the day. 0 = the round is off. The setting key keeps
    // its historical name.
    getDailyPool() { return BigInt(q(`SELECT value FROM settings WHERE key='daily_pool'`).value); },
    setDailyPool(baseUnits) {
      run(`INSERT INTO settings(key, value) VALUES('daily_pool', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(baseUnits));
    },

    // --- Per-day participation (the daily Register action) ---
    // Idempotent within a day. A wallet not in this table for a
    // day is NOT in that day's pot split, whatever it holds and
    // whenever it first bound its referral.
    registerForDay(day, address) {
      const existing = q(`SELECT day FROM day_registrations WHERE day = ? AND wallet = ?`, day, address);
      if (existing) return { day, address, alreadyRegistered: true };
      run(`INSERT INTO day_registrations(day, wallet, registered_at) VALUES(?, ?, ?)`,
          day, address, Date.now());
      return { day, address, alreadyRegistered: false };
    },
    isRegisteredForDay(day, address) {
      return Boolean(q(`SELECT day FROM day_registrations WHERE day = ? AND wallet = ?`, day, address));
    },
    dayRegistrations(day) {
      return all(`SELECT wallet FROM day_registrations WHERE day = ? ORDER BY wallet`, day)
        .map((r) => r.wallet);
    },

    // --- Paste registrations (ONE-TIME, permanent — owner rule
    // 2026-11-05: "They shouldn't have to do it every day if they
    // are holding") ---
    // Pasting an address registers the wallet PERMANENTLY: every
    // payout run includes ALL wallets in this table, however long
    // ago they pasted. Pasting again is harmless (it only refreshes
    // the bookkeeping timestamp — eligibility never expires). The
    // ONLY way off the list is the minimum-holding rule: a payout
    // build removes a wallet whose balance is below the limit
    // (removeRegistration), and it rejoins only by pasting again.
    recordRegistration(address, ts = Date.now()) {
      run(`INSERT INTO registrations(wallet, registered_at) VALUES(?, ?)
           ON CONFLICT(wallet) DO UPDATE SET registered_at = excluded.registered_at`,
          address, ts);
      return { wallet: address, registeredAt: ts };
    },
    registrationFor(address) {
      const r = q(`SELECT registered_at FROM registrations WHERE wallet = ?`, address);
      return r ? r.registered_at : null;
    },
    // Every currently-registered wallet (the payout participant
    // list), wallet-sorted for deterministic splits.
    allRegistrations() {
      return all(`SELECT wallet, registered_at FROM registrations ORDER BY wallet`)
        .map((r) => ({ wallet: r.wallet, registeredAt: r.registered_at }));
    },
    // Minimum-holding enforcement: drop a wallet from the
    // registration list entirely. Past accruals/payments in the
    // ledger are NOT touched — only future participation ends
    // until the wallet pastes its address again.
    removeRegistration(address) {
      run(`DELETE FROM registrations WHERE wallet = ?`, address);
    },
    // DEPRECATED (kept for older tests/tools): the pre-2026-11-05
    // rolling-24h-window query. Eligibility no longer uses it.
    registrationsWithin(windowStart, windowEnd) {
      return all(`SELECT wallet, registered_at FROM registrations
                  WHERE registered_at > ? AND registered_at <= ? ORDER BY wallet`,
                 windowStart, windowEnd)
        .map((r) => ({ wallet: r.wallet, registeredAt: r.registered_at }));
    },

    // --- Daily payout amount + hard limit (owner's final model) ---
    // TWO separate numbers, never merged:
    // (1) DAILY PAYOUT AMOUNT in micro-USD (1e6 = $1): the specific
    //     amount the owner sets to be split that day. Owner's
    //     current value: $0.50 total across ALL holders. Converted
    //     to FRG at the payout run's live price. 0 = nothing pays.
    getDailyPayoutUsdMicro() {
      const r = q(`SELECT value FROM settings WHERE key = 'daily_payout_usd_micro'`);
      if (r) return BigInt(r.value);
      const legacy = q(`SELECT value FROM settings WHERE key = 'daily_cap_usd_micro'`);
      return legacy ? BigInt(legacy.value) : 500000n;
    },
    setDailyPayoutUsdMicro(micro) {
      run(`INSERT INTO settings(key, value) VALUES('daily_payout_usd_micro', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(micro));
    },
    // (2) DAILY HARD LIMIT in FRG base units: an absolute ceiling
    //     on what a day can pay — NOT the pot and NOT a target.
    //     Owner's number: 2,000 FRG/day. A day never pays more
    //     than this, and never more than the pool holds.
    getDailyLimitBase() {
      const r = q(`SELECT value FROM settings WHERE key = 'daily_limit_base'`);
      return r ? BigInt(r.value) : 2_000_000_000n;
    },
    setDailyLimitBase(baseUnits) {
      run(`INSERT INTO settings(key, value) VALUES('daily_limit_base', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(baseUnits));
    },
    // (3) MINIMUM HOLDING in FRG base units (owner rule,
    //     2026-11-05): at each payout build, a registered wallet
    //     whose balance is BELOW this is removed from registration
    //     entirely (it can rejoin only by pasting again). A balance
    //     AT the limit stays. SHIPPED DEFAULT IS A PLACEHOLDER —
    //     100 FRG — until the owner sets his real number.
    getMinHoldingBase() {
      const r = q(`SELECT value FROM settings WHERE key = 'min_holding_base'`);
      return r ? BigInt(r.value) : 100_000_000n;
    },
    setMinHoldingBase(baseUnits) {
      run(`INSERT INTO settings(key, value) VALUES('min_holding_base', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(baseUnits));
    },
    // (4) SPLIT COUNTDOWN TIMER deadline, epoch milliseconds
    //     (owner, 2026-11-05). 0 = no timer. When > 0, a payout
    //     build's participant cutoff is this instant: wallets
    //     registered AT/BEFORE it are in the split; wallets
    //     registered after it are NOT in that split (they stay
    //     registered — they are simply in the next one).
    getSplitDeadlineMs() {
      const r = q(`SELECT value FROM settings WHERE key = 'split_deadline_ms'`);
      const n = r ? Number(r.value) : 0;
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    },
    setSplitDeadlineMs(ms) {
      const n = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Math.trunc(Number(ms)) : 0;
      run(`INSERT INTO settings(key, value) VALUES('split_deadline_ms', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(n));
    },

    // --- Payout runs (owner-pressed, one record per day) ---
    savePayoutRun(rec) {
      run(`INSERT INTO payout_runs(day, status, pressed_at, window_start, window_end,
             registered_count, total_owed, cap_base, cap_usd_micro, total_paid, shortfall, detail)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET status = excluded.status,
             pressed_at = excluded.pressed_at, window_start = excluded.window_start,
             window_end = excluded.window_end, registered_count = excluded.registered_count,
             total_owed = excluded.total_owed, cap_base = excluded.cap_base,
             cap_usd_micro = excluded.cap_usd_micro, total_paid = excluded.total_paid,
             shortfall = excluded.shortfall, detail = excluded.detail`,
          rec.day, rec.status, rec.pressedAt, rec.windowStart, rec.windowEnd,
          rec.registeredCount, String(rec.totalSplit), rec.potBase === null ? null : String(rec.potBase),
          String(rec.payoutUsdMicro), String(rec.totalPaid), String(rec.shortfall),
          JSON.stringify(rec.detail || []));
    },
    _payoutRunRow(r) {
      if (!r) return null;
      return {
        day: r.day, status: r.status, pressedAt: r.pressed_at,
        windowStart: r.window_start, windowEnd: r.window_end,
        registeredCount: r.registered_count,
        totalSplit: BigInt(r.total_owed),
        potBase: r.cap_base === null ? null : BigInt(r.cap_base),
        payoutUsdMicro: BigInt(r.cap_usd_micro),
        totalPaid: BigInt(r.total_paid),
        shortfall: BigInt(r.shortfall),
        detail: JSON.parse(r.detail || '[]'),
      };
    },
    getPayoutRun(day) {
      return this._payoutRunRow(q(`SELECT * FROM payout_runs WHERE day = ?`, day));
    },
    latestPayoutRun() {
      return this._payoutRunRow(q(`SELECT * FROM payout_runs ORDER BY day DESC LIMIT 1`));
    },
    dayRecorded(day) {
      return Boolean(q(`SELECT day FROM day_pools WHERE day = ?`, day));
    },
    daySnapshots(day) {
      return all(`SELECT wallet, balance FROM snapshots WHERE day = ? ORDER BY wallet`, day)
        .map((r) => ({ wallet: r.wallet, balance: BigInt(r.balance) }));
    },
    accrualForDay(day, wallet, kind = 'share') {
      const r = q(`SELECT amount FROM accruals WHERE day = ? AND wallet = ? AND kind = ?`, day, wallet, kind);
      return r ? BigInt(r.amount) : 0n;
    },
    getAffiliateRateBps() { return Number(q(`SELECT value FROM settings WHERE key='affiliate_rate_bps'`).value); },
    setAffiliateRateBps(bps) {
      run(`INSERT INTO settings(key, value) VALUES('affiliate_rate_bps', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(bps));
    },
    // Conversion audit: the FIRST migration record (FRG -> USTC,
    // migration #1), or null if this store somehow predates the
    // migration code without having run it. Amounts are BigInt base
    // units: archived amounts are legacy FRG; see
    // runLegacyFrgRewardMigration above for the exact rule.
    getRewardCurrencyMigration() {
      const r = q(`SELECT * FROM reward_currency_migrations ORDER BY id ASC LIMIT 1`);
      if (!r) return null;
      return {
        id: r.id,
        fromSymbol: r.from_symbol,
        toSymbol: r.to_symbol,
        toDenom: r.to_denom,
        archivedRows: r.archived_rows,
        archivedAmount: BigInt(r.archived_amount),
        archivedUnpaidAmount: BigInt(r.archived_unpaid_amount),
        legacyDailyPool: BigInt(r.legacy_daily_pool),
        migratedAt: r.migrated_at,
      };
    },
    // ALL migration records, in order (migration #1 FRG -> USTC,
    // then migration #2 USTC -> FRG). The full switch history.
    getRewardCurrencyMigrations() {
      return all(`SELECT * FROM reward_currency_migrations ORDER BY id ASC`).map((r) => ({
        id: r.id,
        fromSymbol: r.from_symbol,
        toSymbol: r.to_symbol,
        toDenom: r.to_denom,
        archivedRows: r.archived_rows,
        archivedAmount: BigInt(r.archived_amount),
        archivedUnpaidAmount: BigInt(r.archived_unpaid_amount),
        legacyDailyPool: BigInt(r.legacy_daily_pool),
        migratedAt: r.migrated_at,
      }));
    },
    legacyAccruals() {
      return all(`SELECT * FROM legacy_frg_accruals ORDER BY legacy_id`);
    },
    // Migration #2's archive: USTC-denominated accrual rows retired
    // by the USTC -> FRG switch.
    legacyUstcAccruals() {
      return all(`SELECT * FROM legacy_ustc_accruals ORDER BY legacy_id`);
    },
    // The one-time 2026-11-15 catch-up credit (see
    // applyCatchupCredit20261115): when it was applied (epoch ms,
    // or null) and the credit rows as recorded in the accrual
    // ledger. Read-only audit view — the rows themselves are
    // ordinary accruals of kind 'catchup-2026-11-15' and flow
    // through claimable()/Collect like any other accrual.
    catchupCredit20261115() {
      const flag = q(`SELECT value FROM settings WHERE key = 'catchup_2026_11_15_applied_at'`);
      const rows = all(
        `SELECT wallet, amount FROM accruals WHERE kind = ? ORDER BY wallet`,
        CATCHUP_CREDIT_KIND)
        .map((r) => ({ wallet: r.wallet, amount: BigInt(r.amount) }));
      return { appliedAt: flag ? Number(flag.value) : null, rows };
    },
    // The one-time 2026-11-16 catch-up credit (see
    // applyCatchupCredit20261116): when it was applied (epoch ms,
    // or null) and the credit rows as recorded in the accrual
    // ledger. Read-only audit view — the rows are ordinary
    // accruals of kind 'catchup-2026-11-16' and flow through
    // claimable()/Collect like any other accrual.
    catchupCredit20261116() {
      const flag = q(`SELECT value FROM settings WHERE key = 'catchup_2026_11_16_applied_at'`);
      const rows = all(
        `SELECT wallet, amount FROM accruals WHERE kind = ? ORDER BY wallet`,
        CATCHUP2_CREDIT_KIND)
        .map((r) => ({ wallet: r.wallet, amount: BigInt(r.amount) }));
      return { appliedAt: flag ? Number(flag.value) : null, rows };
    },
    // The OPERATIVE live reward symbol, maintained by the
    // migrations ('FRG' after migration #2). server.js resolves the
    // descriptor from this via assets.js — nothing hard-codes the
    // live currency. Falls back to 'FRG' if somehow unset.
    getRewardSymbol() {
      const r = q(`SELECT value FROM settings WHERE key = 'reward_symbol'`);
      return r?.value || 'FRG';
    },

    // --- Daily snapshot + accrual (idempotent per day) ---
    // Returns { skipped: true } if this day already accrued — a second
    // run for the same day must NEVER double-accrue (this is also what
    // makes later registrations powerless to change past days).
    // Snapshot balances are FRG (only the day's REGISTERED
    // wallets'); `poolBaseUnits` records the day's POT; shares and
    // bonuses are reward-asset base units from engine.js.
    recordDay(day, poolBaseUnits, snapshotBalances, shares, bonuses) {
      if (q(`SELECT day FROM day_pools WHERE day = ?`, day)) return { skipped: true };
      // node:sqlite has no transaction() helper — explicit BEGIN/COMMIT.
      // A crash mid-write rolls back, so a retry can never half-accrue.
      try {
        db.exec('BEGIN');
        run(`INSERT INTO day_pools(day, pool) VALUES(?, ?)`, day, String(poolBaseUnits));
        for (const { wallet, balance } of snapshotBalances) {
          run(`INSERT INTO snapshots(day, wallet, balance) VALUES(?, ?, ?)`,
              day, wallet, String(balance));
        }
        for (const { wallet, amount } of shares) {
          if (amount > 0n) {
            run(`INSERT INTO accruals(day, wallet, kind, amount) VALUES(?, ?, 'share', ?)`,
                day, wallet, String(amount));
          }
        }
        for (const { wallet, amount } of bonuses) {
          if (amount > 0n) {
            run(`INSERT INTO accruals(day, wallet, kind, amount) VALUES(?, ?, 'bonus', ?)`,
                day, wallet, String(amount));
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
      return { skipped: false };
    },
    snapshotDays() {
      return all(`SELECT day FROM day_pools ORDER BY day`).map((r) => r.day);
    },

    // --- Hourly balance samples (accuracy upgrade, 2026-10-25) ---
    // One sample per wallet per UTC hour; re-sampling the same hour
    // replaces that hour's reading (latest wins). Averages are exact
    // BigInt math: SUM of base-unit samples / sample count (integer
    // division drops < 1 base unit — far below display precision, and
    // the split's dust rule still makes shares sum exactly to the pool).
    recordBalanceSample(day, wallet, hour, balance) {
      run(`INSERT INTO balance_samples(day, wallet, hour, balance) VALUES(?, ?, ?, ?)
           ON CONFLICT(day, wallet, hour) DO UPDATE SET balance = excluded.balance`,
          day, wallet, hour, String(balance));
    },
    // Map wallet -> { average: BigInt, samples: n } for one day.
    // Wallets with no samples that day are absent — callers fall back
    // to a live balance read for them.
    averageBalances(day) {
      const rows = all(`SELECT wallet, SUM(CAST(balance AS INTEGER)) AS s, COUNT(*) AS n
                        FROM balance_samples WHERE day = ? GROUP BY wallet`, day);
      const out = new Map();
      for (const r of rows) {
        out.set(r.wallet, { average: BigInt(r.s) / BigInt(r.n), samples: r.n });
      }
      return out;
    },
    sampleStats(day) {
      const r = q(`SELECT COUNT(*) AS rows_n, COUNT(DISTINCT wallet) AS holders_n
                   FROM balance_samples WHERE day = ?`, day);
      return { samples: r.rows_n, holders: r.holders_n };
    },
    // Samples older than the cutoff day are dead weight: a day that
    // has passed can never be re-snapshotted (recordDay refuses
    // duplicates), so its samples are never read again.
    pruneSamples(beforeDay) {
      run(`DELETE FROM balance_samples WHERE day < ?`, beforeDay);
    },

    // --- Ledgers (active base ledger: live reward asset — FRG
    // base units since migration #2; see the migration records) ---
    accrued(wallet) {
      const r = q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                   FROM accruals WHERE wallet = ?`, wallet);
      return BigInt(r.t);
    },
    paid(wallet) {
      const r = q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                   FROM payments WHERE wallet = ? AND status IN ('pending', 'confirmed')`, wallet);
      return BigInt(r.t);
    },
    claimable(wallet) {
      const c = this.accrued(wallet) - this.paid(wallet);
      return c > 0n ? c : 0n;
    },
    totalAccrued() {
      return BigInt(q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t FROM accruals`).t);
    },
    totalPaid() {
      return BigInt(q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                      FROM payments WHERE status IN ('pending', 'confirmed')`).t);
    },

    // --- Payments: pending -> confirmed (or void on failure) ---
    // Pending rows count as paid, so a crash between send and confirm
    // can never double-pay: the next collect sees the pending amount
    // as already spoken for. A failed send voids the pending row.
    createPendingPayment(wallet, amount) {
      const r = run(`INSERT INTO payments(wallet, amount, status, txhash, created_at)
                     VALUES(?, ?, 'pending', NULL, ?)`, wallet, String(amount), Date.now());
      return Number(r.lastInsertRowid);
    },
    confirmPayment(id, txhash) {
      run(`UPDATE payments SET status = 'confirmed', txhash = ? WHERE id = ?`, txhash, id);
    },
    voidPayment(id) {
      run(`UPDATE payments SET status = 'void' WHERE id = ?`, id);
    },
    paymentsFor(wallet) {
      return all(`SELECT * FROM payments WHERE wallet = ? ORDER BY id DESC LIMIT 20`, wallet);
    },

    // --- Accounting reads (owner's admin accounting view, 2026-11-07) ---
    // Read-only whole-ledger queries for THIS app's own books. FRG
    // Hold & Earn accounting lives entirely inside this app — it is
    // fully separate from any other product's accounting (no shared
    // ledger, no cross-references); only the presentation style is
    // shared. Nothing here writes.
    // Every payout run ever recorded, oldest first.
    allPayoutRuns() {
      return all(`SELECT * FROM payout_runs ORDER BY day ASC`)
        .map((r) => this._payoutRunRow(r));
    },
    // Every base payment row ever recorded (pending + confirmed +
    // void), oldest first. Amounts are BigInt base units.
    allPayments() {
      return all(`SELECT * FROM payments ORDER BY id ASC`).map((r) => ({
        id: r.id, wallet: r.wallet, amount: BigInt(r.amount),
        status: r.status, txhash: r.txhash, createdAt: r.created_at,
      }));
    },
    // The most recent day with recorded payout snapshot balances
    // (the holdings the latest recorded split used), or null.
    latestSnapshotDay() {
      const r = q(`SELECT MAX(day) AS d FROM snapshots`);
      return r && r.d ? r.d : null;
    },

    // --- Referrals ---
    referralsOf(referrer) {
      return all(`SELECT address FROM wallets WHERE referrer = ? ORDER BY address`, referrer)
        .map((r) => r.address);
    },
    referralEarned(referrer) {
      // Bonus accruals credited to the referrer, across all days.
      const r = q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                   FROM accruals WHERE wallet = ? AND kind = 'bonus'`, referrer);
      return BigInt(r.t);
    },

    // --- NFT bonus settings (all admin-settable, never hardcoded) ---
    getNftCollection() { return q(`SELECT value FROM settings WHERE key='nft_collection'`).value; },
    // Bonus collections list (JSON array in settings): the CW721
    // collections whose holdings count toward the NFT bonus. A
    // holder's tokens across ALL of them consolidate into one count.
    // Falls back to the legacy single 'nft_collection' (the original
    // bonus + mint collection) when the list was never set, so older
    // deployments keep their exact behavior. The legacy value also
    // remains the MINT collection — minting is a separate flow.
    getNftCollections() {
      let list = [];
      try {
        const raw = q(`SELECT value FROM settings WHERE key='nft_collections'`);
        const parsed = raw ? JSON.parse(raw.value) : [];
        if (Array.isArray(parsed)) list = parsed;
      } catch { list = []; }
      // Collections are contracts (64-char addresses); the 44-char
      // wallet shape is also kept for historical stored values.
      list = [...new Set(list.filter((a) => isValidTerraAddress(a) || isValidTerraContractAddress(a)))];
      if (list.length) return list;
      const legacy = this.getNftCollection();
      return legacy ? [legacy] : [];
    },
    // Excluded wallets list (JSON array in settings): wallets that
    // NEVER count toward the NFT bonus — e.g. the owner's own wallet
    // holding unsold bonus stock bought to give away. A snapshot
    // records 0 for them without any chain read; their BASE
    // hold-and-earn rewards are completely unaffected. Admin-set
    // only, empty by default, no legacy fallback.
    getNftExcludedWallets() {
      let list = [];
      try {
        const raw = q(`SELECT value FROM settings WHERE key='nft_excluded_wallets'`);
        const parsed = raw ? JSON.parse(raw.value) : [];
        if (Array.isArray(parsed)) list = parsed;
      } catch { list = []; }
      return [...new Set(list.filter((a) => isValidTerraAddress(a)))];
    },
    getNftMintCost() { return BigInt(q(`SELECT value FROM settings WHERE key='nft_mint_cost'`).value); },
    // Per-type daily bonus rates (base units): { bonus, common,
    // uncommon }. Defaults ship at the owner-decided 4 / 50 / 100
    // FRG (see the defaults insert above); each is independently
    // admin-settable, and 0 disables that type's bonus.
    getNftBonusRates() {
      const rate = (key) => {
        const r = q(`SELECT value FROM settings WHERE key = ?`, key);
        return r ? BigInt(r.value) : 0n;
      };
      return {
        bonus: rate('nft_bonus_rate_bonus'),
        common: rate('nft_bonus_rate_common'),
        uncommon: rate('nft_bonus_rate_uncommon'),
      };
    },
    // Zombie bonus settings (owner order, 2026-12-01): the Lunc
    // Zombies-Commandos collection address ('' = not connected, the
    // count reads 0 without any chain call) and its FLAT per-NFT
    // daily rate in base units — independent of the per-type rates
    // above, admin-settable, 0 = counted but not accruing.
    getZombieCollection() {
      const r = q(`SELECT value FROM settings WHERE key='nft_zombie_collection'`);
      return r ? r.value : '';
    },
    getZombieRate() {
      const r = q(`SELECT value FROM settings WHERE key='nft_zombie_rate'`);
      return r ? BigInt(r.value) : 0n;
    },
    getNftThreshold() { return Number(q(`SELECT value FROM settings WHERE key='nft_threshold'`).value); },
    getNftSupplyCap() { return Number(q(`SELECT value FROM settings WHERE key='nft_supply_cap'`).value); },
    getNftBonusPoolWallet() { return q(`SELECT value FROM settings WHERE key='nft_bonus_pool_wallet'`).value; },
    getNftSettings() {
      return {
        collection: this.getNftCollection(),
        collections: this.getNftCollections(),
        excludedWallets: this.getNftExcludedWallets(),
        mintCost: this.getNftMintCost(),
        bonusRates: this.getNftBonusRates(),
        zombieCollection: this.getZombieCollection(),
        zombieRate: this.getZombieRate(),
        threshold: this.getNftThreshold(),
        supplyCap: this.getNftSupplyCap(),
        bonusPoolWallet: this.getNftBonusPoolWallet(),
      };
    },
    setNftSettings(updates) {
      const map = {
        collection: 'nft_collection', collections: 'nft_collections',
        excludedWallets: 'nft_excluded_wallets',
        mintCost: 'nft_mint_cost',
        bonusRateBonus: 'nft_bonus_rate_bonus',
        bonusRateCommon: 'nft_bonus_rate_common',
        bonusRateUncommon: 'nft_bonus_rate_uncommon',
        zombieCollection: 'nft_zombie_collection',
        zombieRate: 'nft_zombie_rate',
        threshold: 'nft_threshold',
        supplyCap: 'nft_supply_cap', bonusPoolWallet: 'nft_bonus_pool_wallet',
      };
      for (const [field, key] of Object.entries(map)) {
        if (field in updates) {
          const value = field === 'collections' || field === 'excludedWallets'
            ? JSON.stringify(updates[field])
            : String(updates[field]);
          run(`INSERT INTO settings(key, value) VALUES(?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              key, value);
        }
      }
    },

    // --- NFT snapshot + accrual (idempotent per day, like recordDay) ---
    // counts: [{wallet, nftCount, typeCounts?: {bonus, common,
    // uncommon}, zombieCount?}], bonuses: [{wallet, amount: BigInt}].
    // typeCounts is the per-type split behind nftCount; entries
    // without it record zeros per type (their split was never read).
    // zombieCount is the holder's Lunc Zombies-Commandos count for
    // the day (2026-12-01); entries without it record 0. The bonus
    // amount already includes the zombie share — the caller folds
    // count x zombie rate into the same day's accrual, so the NFT
    // bonus stays ONE ledger and ONE pool, exactly like the FRG
    // types.
    recordNftDay(day, counts, bonuses) {
      if (q(`SELECT day FROM nft_days WHERE day = ?`, day)) return { skipped: true };
      try {
        db.exec('BEGIN');
        run(`INSERT INTO nft_days(day) VALUES(?)`, day);
        for (const { wallet, nftCount, typeCounts, zombieCount } of counts) {
          run(`INSERT INTO nft_snapshots(day, wallet, nft_count, count_bonus, count_common, count_uncommon, count_zombie)
               VALUES(?, ?, ?, ?, ?, ?, ?)`,
              day, wallet, nftCount,
              Math.max(0, Math.floor(Number(typeCounts?.bonus) || 0)),
              Math.max(0, Math.floor(Number(typeCounts?.common) || 0)),
              Math.max(0, Math.floor(Number(typeCounts?.uncommon) || 0)),
              Math.max(0, Math.floor(Number(zombieCount) || 0)));
        }
        for (const { wallet, amount } of bonuses) {
          if (amount > 0n) {
            run(`INSERT INTO nft_accruals(day, wallet, amount) VALUES(?, ?, ?)`,
                day, wallet, String(amount));
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
      return { skipped: false };
    },
    nftSnapshotDays() {
      return all(`SELECT day FROM nft_days ORDER BY day`).map((r) => r.day);
    },
    latestNftCount(wallet) {
      const r = q(`SELECT nft_count FROM nft_snapshots WHERE wallet = ?
                   ORDER BY day DESC LIMIT 1`, wallet);
      return r ? r.nft_count : 0;
    },
    // Per-type split of the wallet's latest NFT snapshot:
    // { bonus, common, uncommon }. All zeros when the wallet has no
    // snapshot, was excluded, or the snapshot predates type reads.
    latestNftTypeCounts(wallet) {
      const r = q(`SELECT count_bonus, count_common, count_uncommon
                   FROM nft_snapshots WHERE wallet = ?
                   ORDER BY day DESC LIMIT 1`, wallet);
      return {
        bonus: r ? r.count_bonus : 0,
        common: r ? r.count_common : 0,
        uncommon: r ? r.count_uncommon : 0,
      };
    },
    // The wallet's Lunc Zombies-Commandos count at its latest NFT
    // snapshot (2026-12-01). 0 when the wallet has no snapshot, was
    // excluded/blocked that day, or the snapshot predates zombie
    // counting — 0 is the honest record in every case.
    latestZombieCount(wallet) {
      const r = q(`SELECT count_zombie FROM nft_snapshots WHERE wallet = ?
                   ORDER BY day DESC LIMIT 1`, wallet);
      return r ? r.count_zombie : 0;
    },
    lastNftSnapshotDay(wallet) {
      const r = q(`SELECT day FROM nft_snapshots WHERE wallet = ?
                   ORDER BY day DESC LIMIT 1`, wallet);
      return r ? r.day : null;
    },

    // --- NFT bonus ledgers (separate from base accruals/payments) ---
    nftAccrued(wallet) {
      const r = q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                   FROM nft_accruals WHERE wallet = ?`, wallet);
      return BigInt(r.t);
    },
    nftPaid(wallet) {
      const r = q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                   FROM nft_payments WHERE wallet = ? AND status IN ('pending', 'confirmed')`, wallet);
      return BigInt(r.t);
    },
    nftClaimable(wallet) {
      const c = this.nftAccrued(wallet) - this.nftPaid(wallet);
      return c > 0n ? c : 0n;
    },
    nftTotalPaid() {
      return BigInt(q(`SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS t
                      FROM nft_payments WHERE status IN ('pending', 'confirmed')`).t);
    },

    // --- Bonus pool ledger: funded ONLY by recorded mint-fee proceeds.
    // Available = funded - (pending + confirmed bonus payments).
    // A bonus Collect must never exceed this tracked balance.
    nftBonusPoolFunded() {
      return BigInt(q(`SELECT value FROM settings WHERE key='nft_bonus_pool_funded'`).value);
    },
    nftBonusPoolAvailable() {
      const avail = this.nftBonusPoolFunded() - this.nftTotalPaid();
      return avail > 0n ? avail : 0n;
    },
    // Records real funding. txhash (when given, e.g. a verified mint
    // tx) is UNIQUE: recording the same tx twice is a no-op that
    // returns { recorded: false } instead of double-crediting.
    fundBonusPool(amount, note, txhash = null) {
      if (txhash) {
        const existing = q(`SELECT id FROM nft_pool_events WHERE txhash = ?`, txhash);
        if (existing) return { recorded: false };
      }
      try {
        db.exec('BEGIN');
        run(`INSERT INTO nft_pool_events(amount, note, txhash, created_at) VALUES(?, ?, ?, ?)`,
            String(amount), note || null, txhash, Date.now());
        const funded = this.nftBonusPoolFunded() + amount;
        run(`INSERT INTO settings(key, value) VALUES('nft_bonus_pool_funded', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(funded));
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      }
      return { recorded: true };
    },

    // --- NFT bonus payments: pending -> confirmed (or void) ---
    // Same pattern as base payments: pending counts as paid, so a crash
    // between send and confirm can never double-pay; a failed send
    // voids the pending row and the bonus stays collectable.
    createPendingNftPayment(wallet, amount) {
      const r = run(`INSERT INTO nft_payments(wallet, amount, status, txhash, created_at)
                     VALUES(?, ?, 'pending', NULL, ?)`, wallet, String(amount), Date.now());
      return Number(r.lastInsertRowid);
    },
    confirmNftPayment(id, txhash) {
      run(`UPDATE nft_payments SET status = 'confirmed', txhash = ? WHERE id = ?`, txhash, id);
    },
    voidNftPayment(id) {
      run(`UPDATE nft_payments SET status = 'void' WHERE id = ?`, id);
    },
    nftPaymentsFor(wallet) {
      return all(`SELECT * FROM nft_payments WHERE wallet = ? ORDER BY id DESC LIMIT 20`, wallet);
    },
    // --- NFT accounting reads (same read-only accounting view) ---
    // Every NFT bonus accrual row, day by day, oldest first.
    allNftAccruals() {
      return all(`SELECT day, wallet, amount FROM nft_accruals ORDER BY day ASC, wallet ASC`)
        .map((r) => ({ day: r.day, wallet: r.wallet, amount: BigInt(r.amount) }));
    },
    // Every NFT bonus payment row ever recorded, oldest first.
    allNftPayments() {
      return all(`SELECT * FROM nft_payments ORDER BY id ASC`).map((r) => ({
        id: r.id, wallet: r.wallet, amount: BigInt(r.amount),
        status: r.status, txhash: r.txhash, createdAt: r.created_at,
      }));
    },
    // Every recorded bonus-pool funding event, oldest first.
    allNftPoolEvents() {
      return all(`SELECT * FROM nft_pool_events ORDER BY id ASC`).map((r) => ({
        id: r.id, amount: BigInt(r.amount), note: r.note,
        txhash: r.txhash, createdAt: r.created_at,
      }));
    },
    // Every wallet that has an NFT snapshot row (any day) — the
    // per-wallet accounting table covers these even when a wallet
    // accrued 0 (e.g. its count ran while it was excluded).
    allNftSnapshotWallets() {
      return all(`SELECT DISTINCT wallet FROM nft_snapshots ORDER BY wallet`)
        .map((r) => r.wallet);
    },
  };
}
