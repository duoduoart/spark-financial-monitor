import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const origin = 'https://spark-monitor.example.test';
const fullWorker = new URL('./dist/server/index.js', import.meta.url);
const migration = await readFile(new URL('./drizzle/0000_snapshots.sql', import.meta.url), 'utf8');
const source = await readFile(fullWorker, 'utf8');
const { default: worker } = await import(fullWorker.href);

// Expose a fixture-only entry point without adding a network route or changing the published Worker.
const fixtureModule = source + '\nexport { refreshMonitor as refreshFixture };\n';
const { refreshFixture } = await import('data:text/javascript;base64,' + Buffer.from(fixtureModule).toString('base64'));

function memoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration);
  const binding = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const prepared = (values = []) => ({
        all: async () => ({ results: statement.all(...values) }),
        run: async () => ({ meta: { changes: statement.run(...values).changes } }),
      });
      return { ...prepared(), bind: (...values) => prepared(values) };
    },
  };
  return {
    binding,
    rows: () => sqlite.prepare('SELECT id, payload FROM monitor_updates ORDER BY observed_at').all(),
    close: () => sqlite.close(),
  };
}

function request(database, path, options) {
  return worker.fetch(new Request(origin + path, options), { DB: database.binding });
}

function post(database, path, body, headers = {}) {
  return request(database, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function mcp(database, method, params) {
  return post(database, '/mcp', { jsonrpc: '2.0', id: 1, method, params });
}

function toolValue(rpc) {
  return JSON.parse(rpc.result.content[0].text);
}

function observation(asOf) {
  return {
    snapshot: {
      asOf,
      runRate: { net: 13_000_000, opex: 10_900_000, usdt: -9_950_000 },
      treasury: { net: 39_000_000, reserve: 34_000_000, funded: 7_790_000, spent: 4_800_000 },
      market: { price: 0.0122, circulating: 3_586_148_202, fdv: 121_960_000, staked: 777_840_000 },
    },
    actuals: [{
      asOf, period: '2026-12', status: 'mtd', gross: 4_290_000, net: 350_000, opex: 370_000, buybacks: 280_000,
    }],
    sourceStatus: { financials: 'fixture' },
  };
}

const database = memoryD1();
const OriginalDate = globalThis.Date;
const originalFetch = globalThis.fetch;
globalThis.Date = class extends OriginalDate {
  constructor(...value) {
    super(...(value.length ? value : ['2026-12-14T02:00:00Z']));
  }

  static now() {
    return OriginalDate.parse('2026-12-14T02:00:00Z');
  }
};
globalThis.fetch = async () => {
  throw new Error('Smoke check uses no external network');
};

try {
  const home = await request(database, '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /^text\/html/);
  assert.match(await home.text(), /Spark 盈利与回购/);

  for (const [path, contentType] of [['/dashboard.css', /^text\/css/], ['/dashboard.js', /^text\/javascript/]]) {
    const staticResponse = await request(database, path);
    assert.equal(staticResponse.status, 200);
    assert.match(staticResponse.headers.get('content-type'), contentType);
    assert.ok((await staticResponse.text()).length > 100);
    assert.equal(await (await request(database, path, { method: 'HEAD' })).text(), '');
  }
  assert.equal((await request(database, '/toString')).status, 404);

  const response = await request(database, '/api/data');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const before = await response.json();
  const { latest, eligibility, actual, forecast, variances } = before.summary;
  assert.equal(eligibility, 1_038_144.5);
  assert.equal(latest.runRate.net, 12_949_721);
  assert.equal(latest.runRate.opex, 10_900_000);
  assert.equal(latest.runRate.surplus, 2_049_721);
  assert.equal(latest.treasury.funded, 7_790_000);
  assert.equal(latest.treasury.pending, 3_100_000);
  assert.notEqual(eligibility, latest.treasury.pending);
  assert.equal(actual.status, 'mtd');
  assert.equal(actual.gross, 3_680_000);
  assert.equal(actual.surplus, -51_710);
  assert.equal(actual.buybacks, 170_200);
  const november = before.actuals.find((point) => point.period === '2026-11');
  assert.equal(november.status, 'closed');
  assert.ok(november.gross > november.net && november.net > november.surplus);
  const jan = forecast.points.find((point) => point.period === '2027-01');
  assert.ok(jan.buybackLow > 1_020_000 && jan.buybackHigh < 1_080_000);
  assert.ok(jan.buybacksOrdered > 440_000 && jan.buybacksOrdered < 445_000);
  const december = variances.find((point) => point.period === '2026-12');
  assert.equal(december.expectedBuybacks, null);
  assert.ok(december.expectedSurplus > 0 && december.expectedSurplus < december.actualGross);
  assert.ok(Date.parse(december.forecastAsOf) < Date.parse(december.asOf));

  const discovery = await (await mcp(database, 'server/discover')).json();
  assert.deepEqual(discovery.result.supportedVersions, ['2026-07-28']);
  const tools = await (await mcp(database, 'tools/list')).json();
  assert.deepEqual(tools.result.tools.map(({ name }) => name).sort(), ['get_spark_monitor', 'refresh_spark_monitor']);
  const invalid = await (await mcp(database, 'tools/call', { name: 'unknown_tool' })).json();
  assert.equal(invalid.error.code, -32601);
  assert.equal((await post(database, '/mcp', {}, { Origin: 'https://wrong.example.test' })).status, 403);
  assert.equal((await post(database, '/api/refresh', {}, { 'Content-Type': 'text/plain' })).status, 415);
  const malformed = await request(database, '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{invalid',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32700);
  assert.equal(database.rows().length, 0);

  const dated = '2026-12-14T00:30:00.000Z';
  const event = observation(dated);
  const legacy = memoryD1();
  try {
    const precise = observation(dated);
    precise.snapshot.treasury.funded = 7_793_035;
    const reconciled = await refreshFixture({ DB: legacy.binding }, { observation: precise });
    assert.equal(reconciled.stored, true);
    assert.ok(!reconciled.summary.alerts.some((alert) => alert.includes('累计回购拨款增加')));
    const extra = observation('2026-12-14T01:30:00.000Z');
    extra.snapshot.treasury.funded = 7_794_035;
    const updated = await refreshFixture({ DB: legacy.binding }, { observation: extra });
    assert.ok(updated.summary.alerts.some((alert) => alert.includes('累计回购拨款增加')));
  } finally {
    legacy.close();
  }
  event.snapshot.savings = {asOf:dated, tvl:500_000_000, idle:180_000_000, apy:.0425, ssr:.038};
  event.snapshot.savingsReturns = {asOf:dated, dataThrough:'2026-12-13', monthly:[{period:'2026-12',value:-310_000}]};
  const first = await refreshFixture({ DB: database.binding }, { weekly: true, observation: event });
  assert.equal(first.ok, true);
  assert.equal(first.stored, true);
  assert.equal(first.summary.eligibility, 1_250_000);
  assert.equal(first.summary.latest.runRate.surplus, 2_100_000);
  assert.equal(first.summary.actual.surplus, -20_000);
  assert.ok(first.summary.latest.treasury.schedules.orders.length);

  const revised = observation('2026-12-14T01:30:00.000Z');
  revised.actuals[0].net = 999_000;
  const duplicate = await refreshFixture({ DB: database.binding }, { weekly: true, observation: revised });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.stored, false);
  assert.deepEqual(database.rows().map(({ id }) => id), ['week:2026-12-14']);

  const read = toolValue(await (await mcp(database, 'tools/call', { name: 'get_spark_monitor' })).json());
  assert.equal(read.summary.latest.asOf, dated);
  assert.deepEqual(read.summary.latest.savings, event.snapshot.savings);
  assert.deepEqual(read.summary.latest.savingsReturns, event.snapshot.savingsReturns);
  assert.equal(read.summary.actual.net, 350_000);
  assert.equal(read.summary.actual.status, 'mtd');
  const persisted = await (await request(database, '/api/data')).json();
  assert.equal(persisted.vintages.length, before.vintages.length + 1);

  // Supplying fabricated observation data over the public RPC must not bypass the source adapter.
  const offline = await (await mcp(database, 'tools/call', {
    name: 'refresh_spark_monitor', arguments: { weekly: true, observation: revised },
  })).json();
  assert.equal(offline.result.isError, true);
  assert.equal(toolValue(offline).ok, false);
  assert.deepEqual(database.rows().map(({ id }) => id), ['week:2026-12-14', 'failure:2026-12-14T02']);
  assert.equal((await (await request(database, '/api/data')).json()).summary.latest.asOf, dated);
  process.stdout.write('Spark Worker smoke checks passed.\n');
} finally {
  globalThis.fetch = originalFetch;
  globalThis.Date = OriginalDate;
  database.close();
}
