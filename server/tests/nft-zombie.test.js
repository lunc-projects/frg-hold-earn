// NFT bonus — LUNC ZOMBIES-COMMANDOS (owner order, 2026-12-01):
// the Commandos CW721 collection joins the SAME NFT bonus as the
// FRG REWARDS collection — same daily snapshot, same separate
// bonus pool ledger, same exclusions (NFT exclusion list AND the
// program blocklist) — priced FLAT per NFT at its OWN admin rate,
// which ships at 0: holdings are counted and displayed, nothing
// accrues until the owner sets the number.
//
// Tom's real test case is encoded verbatim: his wallet kur3 holds
// exactly Commandos #337 and #713 on-chain (verified 2026-12-01
// against the live contract), so the bonus logic must count
// exactly 2 for him. The blocked-wallet fixture is zdnanx, a
// wallet really on the live blocklist (blocklist.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeZombieDailyBonus, validateNftSettings,
  ZOMBIE_COLLECTION_DEFAULT,
} from '../src/nft.js';
import { cw721Count, cw721TypeCountsMulti } from '../src/nftChain.js';
import { openStore } from '../src/store.js';
import { createApp, runSnapshot } from '../src/server.js';
import { isBlocked } from '../src/blocklist.js';

const FRG_REWARDS = 'terra1qhnugpekln5lzlxq83g8ecu0j47r5tga7yryprjuhwaugaamelusgtg0af';
const COMMANDOS = ZOMBIE_COLLECTION_DEFAULT;
const KUR3 = 'terra1kur3cr4vask4lgs3tr4gww7lr0zvc944gjfcqc'; // holds Commandos 337 + 713 (real)
const S = 'terra1hjr335tu8perh0hmqnmmru4aw7llppl9a4svu7'; // holds FRG REWARDS #102 (Common)
const EMPTY = 'terra1' + 'e'.repeat(38); // holds nothing anywhere
const BLOCKED = 'terra1zdnanxgsyy8zqpmy3dfgges4xlzdskqsrx6nm3'; // zdnanx — on the live blocklist
const POOL_WALLET = 'terra1' + 'd'.repeat(38);
const ADMIN = 'terra1' + 'w'.repeat(38);
const SECRET = 'test-secret';
const LCD = 'http://lcd-stub';

const COMMON_102_INFO = {
  token_uri: 'https://ipfs.bigbangx.io/ipfs/QmYnhcUQsqiJqNAZFuTkqHftqki97GFj4zvmcrar5L36wf',
  extension: {
    name: 'FRG 38',
    attributes: [{ display_type: null, trait_type: 'Rarity', value: 'Common' }],
  },
};

// Fixture chain. The blocked wallet HOLDS a Commando on purpose:
// the test proves the snapshot still records 0 for it and never
// even asks the chain about it.
const HOLDINGS = {
  [FRG_REWARDS]: {
    [S]: ['102'],
  },
  [COMMANDOS]: {
    [KUR3]: ['337', '713'],
    [BLOCKED]: ['55'],
  },
};

// Stub LCD serving cw721 `tokens` queries from the fixtures and
// recording every owner queried. failZombie=true -> the Commandos
// tokens query returns HTTP 500.
function stubLcdFetch({ failZombie = false } = {}) {
  const seen = { tokenOwners: [] };
  const fn = async (url) => {
    const m = String(url).match(/\/contract\/([^/]+)\/smart\/(.+)$/);
    assert.ok(m, `unexpected fetch url: ${url}`);
    const [, collection, b64q] = m;
    const query = JSON.parse(Buffer.from(b64q, 'base64').toString('utf8'));
    if (query.nft_info) {
      assert.equal(query.nft_info.token_id, '102');
      return { ok: true, status: 200, json: async () => ({ data: COMMON_102_INFO }) };
    }
    const { owner, limit = 30, start_after } = query.tokens;
    seen.tokenOwners.push(`${collection}:${owner}`);
    if (failZombie && collection === COMMANDOS) {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    const all = (HOLDINGS[collection] && HOLDINGS[collection][owner]) || [];
    let from = 0;
    if (start_after) from = all.indexOf(start_after) + 1;
    const tokens = all.slice(from, from + limit);
    return { ok: true, status: 200, json: async () => ({ data: { tokens } }) };
  };
  fn.seen = seen;
  return fn;
}

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frg-zombie-'));
  return openStore(path.join(dir, 'test.db'));
}

// Production-shaped fetchers (the same wiring server.js uses).
function fetchers(store) {
  return {
    fetchNftCounts: (addr) => cw721TypeCountsMulti(LCD, store.getNftCollections(), addr),
    fetchZombieCount: (addr) => cw721Count(LCD, store.getZombieCollection(), addr),
  };
}

// --- Pure math ---

test('zombie bonus math: flat count x rate; zero rate or zero count is zero', () => {
  assert.equal(computeZombieDailyBonus(2, 3_000_000n), 6_000_000n);
  assert.equal(computeZombieDailyBonus(2, 0n), 0n);
  assert.equal(computeZombieDailyBonus(0, 3_000_000n), 0n);
});

// --- Settings: shipped defaults + validation + persistence ---

test('store: zombie defaults — Commandos connected, rate 0 (counted, not accruing)', () => {
  const store = tempStore();
  assert.equal(store.getZombieCollection(), COMMANDOS);
  assert.equal(store.getZombieRate(), 0n);
  const s = store.getNftSettings();
  assert.equal(s.zombieCollection, COMMANDOS);
  assert.equal(s.zombieRate, 0n);
});

test('settings: zombie fields validate like the other NFT settings', () => {
  assert.equal(validateNftSettings({ zombieRateWhole: '3' }).zombieRate, 3_000_000n);
  assert.equal(validateNftSettings({ zombieCollection: COMMANDOS }).zombieCollection, COMMANDOS);
  assert.equal(validateNftSettings({ zombieCollection: '' }).zombieCollection, '');
  assert.throws(() => validateNftSettings({ zombieCollection: 'not-an-address' }), /invalid zombie collection/);
  assert.throws(() => validateNftSettings({ zombieRateWhole: '-1' }), /invalid zombie NFT rate/);
});

test('store: an admin-set zombie rate survives a reopen (defaults never clobber)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frg-zombie-'));
  const file = path.join(dir, 'test.db');
  const s1 = openStore(file);
  s1.setNftSettings({ zombieRate: 7_000_000n });
  const s2 = openStore(file);
  assert.equal(s2.getZombieRate(), 7_000_000n);
  assert.equal(s2.getZombieCollection(), COMMANDOS); // shipped default intact
});

// --- Chain counting: Tom's real holdings shape ---

test('chain count: kur3 counts exactly 2 Commandos (337 + 713); empty wallet counts 0', async () => {
  const realFetch = global.fetch;
  global.fetch = stubLcdFetch();
  try {
    assert.equal(await cw721Count(LCD, COMMANDOS, KUR3), 2);
    assert.equal(await cw721Count(LCD, COMMANDOS, EMPTY), 0);
    assert.equal(await cw721Count(LCD, '', KUR3), 0); // unconfigured = 0, no chain call
  } finally { global.fetch = realFetch; }
});

// --- Snapshot end to end ---

test('snapshot at the shipped rate 0: zombies counted, accruals EXACTLY as without them', async () => {
  const realFetch = global.fetch;
  const stub = stubLcdFetch();
  global.fetch = stub;
  try {
    const store = tempStore();
    for (const w of [KUR3, S, EMPTY, BLOCKED]) store.registerWallet(w, null);
    store.setNftSettings({ collections: [FRG_REWARDS] });
    const { fetchNftCounts, fetchZombieCount } = fetchers(store);
    const out = await runSnapshot(store, async () => 1_000_000n, '2026-12-01', fetchNftCounts, fetchZombieCount);
    assert.equal(out.nft.skipped, false);

    // Tom's case: exactly 2 Commandos recorded; rate 0 -> no accrual.
    assert.equal(store.latestZombieCount(KUR3), 2);
    assert.equal(store.nftAccrued(KUR3), 0n);

    // FRG side untouched: #102 Common still accrues its 50 FRG.
    assert.deepEqual(store.latestNftTypeCounts(S), { bonus: 0, common: 1, uncommon: 0 });
    assert.equal(store.latestZombieCount(S), 0);
    assert.equal(store.nftAccrued(S), 50_000_000n);

    // A wallet holding nothing counts 0 of everything.
    assert.equal(store.latestZombieCount(EMPTY), 0);
    assert.equal(store.nftAccrued(EMPTY), 0n);

    // Blocklisted: holds a Commando on the fixture chain, but the
    // snapshot records 0, accrues nothing, and never chain-reads it.
    assert.ok(isBlocked(BLOCKED));
    assert.equal(store.latestZombieCount(BLOCKED), 0);
    assert.equal(store.nftAccrued(BLOCKED), 0n);
    assert.ok(!stub.seen.tokenOwners.some((x) => x.endsWith(BLOCKED)),
      'blocklisted wallet must not be token-queried');
  } finally { global.fetch = realFetch; }
});

test('snapshot with the zombie rate set: Commandos accrue count x rate into the same ledger', async () => {
  const realFetch = global.fetch;
  global.fetch = stubLcdFetch();
  try {
    const store = tempStore();
    for (const w of [KUR3, S]) store.registerWallet(w, null);
    store.setNftSettings({ collections: [FRG_REWARDS], zombieRate: 3_000_000n });
    const { fetchNftCounts, fetchZombieCount } = fetchers(store);
    await runSnapshot(store, async () => 1_000_000n, '2026-12-01', fetchNftCounts, fetchZombieCount);
    assert.equal(store.nftAccrued(KUR3), 6_000_000n); // 2 Commandos x 3 FRG
    assert.equal(store.nftAccrued(S), 50_000_000n); // FRG Common only, no zombies
    // A second day stacks in the same claimable ledger.
    await runSnapshot(store, async () => 1_000_000n, '2026-12-02', fetchNftCounts, fetchZombieCount);
    assert.equal(store.nftAccrued(KUR3), 12_000_000n);
    assert.equal(store.nftClaimable(KUR3), 12_000_000n);
  } finally { global.fetch = realFetch; }
});

test('snapshot: an excluded wallet\'s Commandos are never read and never counted', async () => {
  const realFetch = global.fetch;
  const stub = stubLcdFetch();
  global.fetch = stub;
  try {
    const store = tempStore();
    store.registerWallet(KUR3, null);
    store.setNftSettings({ collections: [FRG_REWARDS], excludedWallets: [KUR3], zombieRate: 3_000_000n });
    const { fetchNftCounts, fetchZombieCount } = fetchers(store);
    const out = await runSnapshot(store, async () => 1_000_000n, '2026-12-01', fetchNftCounts, fetchZombieCount);
    assert.equal(out.nft.skipped, false);
    assert.equal(store.latestZombieCount(KUR3), 0);
    assert.equal(store.nftAccrued(KUR3), 0n);
    assert.ok(!stub.seen.tokenOwners.some((x) => x.endsWith(KUR3)),
      'excluded wallet must not be token-queried');
  } finally { global.fetch = realFetch; }
});

test('snapshot: a zombie read failure skips the whole NFT day — no partial counts', async () => {
  const realFetch = global.fetch;
  global.fetch = stubLcdFetch({ failZombie: true });
  try {
    const store = tempStore();
    store.registerWallet(S, null);
    store.setNftSettings({ collections: [FRG_REWARDS] });
    const { fetchNftCounts, fetchZombieCount } = fetchers(store);
    const out = await runSnapshot(store, async () => 1_000_000n, '2026-12-01', fetchNftCounts, fetchZombieCount);
    assert.equal(out.nft.skipped, true);
    assert.deepEqual(store.nftSnapshotDays(), []); // nothing partial — FRG side included
    assert.equal(store.nftAccrued(S), 0n);
  } finally { global.fetch = realFetch; }
});

// --- HTTP views ---

function fakePayout() {
  const sent = [];
  return {
    sent, configured: true, canSend: true,
    address: async () => POOL_WALLET,
    getBalance: async () => 100_000_000n,
    getUstcBalance: async () => 100_000_000n,
    send: async (to, amount) => { sent.push({ to, amount }); return 'FAKETX123'; },
  };
}

async function startApp(store) {
  const app = createApp({
    store,
    payout: fakePayout(),
    config: { lcdUrl: LCD, rpcUrl: '', adminWallet: ADMIN, adminSecret: SECRET },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const post = (base, p, body, headers = {}) => fetch(`${base}${p}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body || {}),
}).then(async (r) => ({ status: r.status, body: await r.json() }));
const get = (base, p, headers = {}) => fetch(`${base}${p}`, { headers })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const adminHeaders = { 'x-admin-wallet': ADMIN, 'x-admin-secret': SECRET };

test('views: /api/nft shows the holder\'s zombie count + rate state; stats/admin agree', async (t) => {
  const realFetch = global.fetch;
  global.fetch = stubLcdFetch();
  const store = tempStore();
  store.registerWallet(KUR3, null);
  store.setNftSettings({ collections: [FRG_REWARDS] });
  const { fetchNftCounts, fetchZombieCount } = fetchers(store);
  await runSnapshot(store, async () => 1_000_000n, '2026-12-01', fetchNftCounts, fetchZombieCount);
  global.fetch = realFetch;

  const { server, base } = await startApp(store);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const view = await get(base, `/api/nft?address=${KUR3}`);
  assert.equal(view.body.zombieConfigured, true);
  assert.equal(view.body.zombieCollection, COMMANDOS);
  assert.equal(view.body.zombieCollectionName, 'Lunc Zombies-Commandos');
  assert.equal(view.body.zombieCount, 2);
  assert.equal(view.body.zombieRateWhole, '0');
  assert.equal(view.body.zombieRateSet, false);
  assert.match(view.body.zombieNotice, /counted/);

  const stats = await get(base, '/api/stats');
  assert.equal(stats.body.nft.zombieCollection, COMMANDOS);
  assert.equal(stats.body.nft.zombieRateWhole, '0');

  const admin = await get(base, '/api/admin/nft', adminHeaders);
  assert.equal(admin.body.zombieCollection, COMMANDOS);
  assert.equal(admin.body.zombieRate, '0');
});

test('admin HTTP: the zombie rate is settable on its own; a bad rate is a 400', async (t) => {
  const store = tempStore();
  const { server, base } = await startApp(store);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ok = await post(base, '/api/admin/nft/settings', { zombieRateWhole: '5' }, adminHeaders);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.zombieRateWhole, '5');
  assert.equal(ok.body.zombieRateSet, true);
  assert.equal(ok.body.bonusRatesWhole.common, '50'); // FRG rates untouched
  const bad = await post(base, '/api/admin/nft/settings', { zombieRateWhole: '-2' }, adminHeaders);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /invalid zombie NFT rate/);
  const got = await get(base, '/api/admin/nft', adminHeaders);
  assert.equal(got.body.zombieRateWhole, '5'); // unchanged by the rejected write
});
