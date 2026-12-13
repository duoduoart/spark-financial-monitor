function json(payload, status = 200) {
  return Response.json(payload, {status, headers: {'cache-control': 'no-store', 'x-content-type-options': 'nosniff'}});
}

function collectUnique(entries, identity) {
  return [...new Map(entries.map((entry) => [identity(entry), entry])).values()];
}

async function getData(env) {
  const result = env?.DB
    ? await env.DB.prepare('SELECT payload FROM monitor_updates ORDER BY observed_at DESC LIMIT 240').all()
    : {results: []};
  const runs = (result.results ?? []).map((row) => JSON.parse(row.payload));
  const decisions = runs.filter((run) => run.ok).reverse();
  const snapshots = collectUnique([...seed.snapshots, ...decisions.map((run) => run.snapshot)], (row) => row.asOf)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
  const storedActuals = decisions.flatMap((run) => run.actuals.map((row) => {
    if (row.status !== 'mtd' || row.cutoff) return row;
    const cutoff = sparkStatementCutoff(run.sourceStatus?.incomeStatement?.dataThrough, row.asOf);
    return cutoff?.slice(0, 7) === row.period ? {...row, cutoff} : row;
  }));
  const actuals = collectUnique([...seed.actuals, ...storedActuals], (row) => row.period + ':' + row.asOf)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
  const vintages = collectUnique([...seed.vintages, ...decisions.map((run) => run.vintage)], (row) => row.asOf)
    .sort((a, b) => a.asOf.localeCompare(b.asOf));
  const data = {
    snapshots, actuals, vintages, sources: seed.sources,
    runs: runs.map(({asOf, ok, sourceStatus, message}) => ({asOf, ok, sourceStatus, message})),
  };
  const recentMonths = actuals.filter((row) => row.status === 'mtd').slice(-12);
  const comparable = collectUnique([...recentMonths, ...visibleActuals(actuals, Infinity)],
    (row) => row.period + ':' + row.asOf).map((row) => ({
    period: row.period, asOf: row.asOf, points: comparableForecasts(row, vintages),
  }));
  return {...data, comparable, summary: monitorSummary(data)};
}

function normalizeActuals(input, snapshot) {
  if (!Array.isArray(input) || input.length > 60) throw new TypeError('Actuals must be an array of at most 60 monthly rows');
  const allowed = ['gross', 'net', 'opex', 'surplus', 'buybacks'];
  return input.map((row) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(row?.period) || !['closed', 'mtd'].includes(row.status)) {
      throw new TypeError('Actuals require a UTC month and either closed or mtd status');
    }
    const observed = new Date(row.asOf ?? snapshot.asOf);
    if (!Number.isFinite(observed.getTime()) || observed.getTime() > Date.parse(snapshot.asOf)) throw new TypeError('Invalid actual cutoff');
    const asOf = observed.toISOString();
    const reportedMonth = asOf.slice(0, 7);
    if (row.status === 'closed' ? row.period >= reportedMonth : row.period !== reportedMonth) {
      throw new TypeError('Actuals status does not match the UTC cutoff month');
    }
    const fields = Object.fromEntries(allowed.map((key) => {
      const value = row[key] ?? null;
      if (value !== null && (!Number.isFinite(value) || (['opex', 'buybacks', 'gross'].includes(key) && value < 0))) {
        throw new TypeError('Invalid number for ' + key);
      }
      return [key, value];
    }));
    if (fields.surplus === null && fields.net !== null && fields.opex !== null) fields.surplus = fields.net - fields.opex;
    const cutoffDate = row.cutoff == null ? null : new Date(row.cutoff);
    if (cutoffDate && (!Number.isFinite(cutoffDate.getTime()) || cutoffDate > observed
      || row.status !== 'mtd' || cutoffDate.toISOString().slice(0, 7) !== row.period)) {
      throw new TypeError('Invalid income statement coverage date');
    }
    const cutoff = cutoffDate?.toISOString();
    return {period: row.period, status: row.status, asOf, ...fields, ...(cutoff ? {cutoff} : {})};
  });
}

function utcWeek(time) {
  const date = new Date(time);
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((date.getUTCDay() + 6) % 7)));
  return monday.toISOString().slice(0, 10);
}

async function saveUpdate(env, update, id) {
  const record = await env.DB.prepare('INSERT OR IGNORE INTO monitor_updates (id, observed_at, payload) VALUES (?, ?, ?)')
    .bind(id, update.asOf, JSON.stringify(update)).run();
  return record.meta?.changes !== 0;
}

function retainVerifiedSchedules(snapshot, previous) {
  if (snapshot.treasury.schedules || !previous?.treasury?.schedules) return snapshot;
  if (!Number.isFinite(snapshot.treasury.funded) || snapshot.treasury.funded !== previous.treasury.funded) return snapshot;
  const active = Object.values(previous.treasury.schedules).some((lots) => lots.some((lot) =>
    Date.parse(lot.start) + lot.days * 86_400_000 > Date.parse(snapshot.asOf)));
  if (active) snapshot.treasury.schedules = previous.treasury.schedules;
  return snapshot;
}

async function refreshMonitor(env, options = {}) {
  if (!env?.DB) return {ok: false, message: '持久化数据库暂不可用。'};
  const attemptedAt = new Date().toISOString();
  const data = await getData(env);
  const sourceStatus = {};
  let params;
  try {
    params = options.observation ?? await fetchSparkSnapshot();
    Object.assign(sourceStatus, params.sourceStatus);
    const snapshot = retainVerifiedSchedules(validateSnapshot(params.snapshot), data.summary.latest);
    const actuals = normalizeActuals(params.actuals ?? [], snapshot);
    if (![snapshot.runRate.net, snapshot.runRate.opex, snapshot.runRate.surplus].every(Number.isFinite)) {
      throw new TypeError('Source did not expose reconciled income and operating expense');
    }
    if (!actuals.some((actual) => Number.isFinite(actual.net) && Number.isFinite(actual.surplus))) {
      throw new TypeError('Source did not expose the income statement');
    }
    if (Date.parse(snapshot.asOf) > Date.parse(attemptedAt) + 300_000) throw new TypeError('Source observation is in the future');
    if (Date.parse(snapshot.asOf) <= Date.parse(data.summary.latest?.asOf)) {
      return {ok: true, stored: false, message: '已检查来源。最新资料仍是当前页面的记录。', sourceStatus, summary: data.summary};
    }
    const vintage = buildForecast({snapshot, actuals: [...data.actuals, ...actuals]});
    const summary = monitorSummary({
      snapshots: [...data.snapshots, snapshot],
      actuals: [...data.actuals, ...actuals],
      vintages: [...data.vintages, vintage],
    });
    const update = {asOf: snapshot.asOf, ok: true, snapshot, actuals, vintage, sourceStatus};
    const id = options.weekly ? 'week:' + utcWeek(snapshot.asOf) : 'hour:' + snapshot.asOf.slice(0, 13);
    const stored = await saveUpdate(env, update, id);
    return {
      ok: true, stored,
      message: stored ? '已保存本次财务快照及预测版本。' : '本周期已经保存过一份原始预测。',
      sourceStatus, summary: stored ? summary : data.summary,
    };
  } catch (error) {
    if (error?.sourceStatus) Object.assign(sourceStatus, error.sourceStatus);
    const update = {asOf: attemptedAt, ok: false, sourceStatus, message: 'Spark 数据源暂未提供可核对的更新。'};
    await saveUpdate(env, update, 'failure:' + attemptedAt.slice(0, 13));
    return {
      ok: false, stored: false,
      message: '本次未取得可核对的资料，页面保留上一份快照。',
      sourceStatus, summary: data.summary,
    };
  }
}

const protocolVersion = '2026-07-28';
const listOfTools = [
  {
    name: 'get_spark_monitor',
    description: 'Read the private Spark financial Site data, forecasts, discrepancies and recent source health.',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  },
  {
    name: 'refresh_spark_monitor',
    description: 'Retrieve public Spark financial data using the hosted adapter. Save a dated private snapshot and forecast if the inputs reconcile. Returns source health and the weekly summary.',
    inputSchema: {type: 'object', properties: {weekly: {type: 'boolean'}}, additionalProperties: false},
  },
];

async function handleSparkMcp(request, env) {
  let message;
  try {
    message = await request.json();
  } catch {
    return json({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}, 400);
  }
  if (!message || Array.isArray(message) || typeof message.method !== 'string') {
    return json({jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Invalid request'}}, 400);
  }
  const rpc = {jsonrpc: '2.0', id: message.id ?? null};
  if (message.method === 'server/discover' || message.method === 'initialize') {
    return json({...rpc, result: {
      supportedVersions: [protocolVersion], protocolVersion, serverInfo: {name: 'Spark Financial Monitor', version: '1.0'},
      capabilities: {tools: {}},
    }});
  }
  if (message.method === 'notifications/initialized') return new Response(null, {status: 202});
  if (message.method === 'ping') return json({...rpc, result: {}});
  if (message.method === 'tools/list') return json({...rpc, result: {tools: listOfTools}});
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    let value;
    if (name === 'get_spark_monitor') {
      const data = await getData(env);
      value = {summary: data.summary, recentRuns: data.runs.slice(0, 3), sources: data.sources};
    } else if (name === 'refresh_spark_monitor') {
      value = await refreshMonitor(env, {weekly: message.params?.arguments?.weekly === true});
    } else {
      return json({...rpc, error: {code: -32601, message: 'Unknown tool'}});
    }
    return json({...rpc, result: {content: [{type: 'text', text: JSON.stringify(value)}], ...(value.ok === false ? {isError: true} : {})}});
  }
  return json({...rpc, error: {code: -32601, message: 'Unknown method'}});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : null;
    if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : asset.body, {
        headers: {'content-type': asset.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff'},
      });
    }
    try {
      if (url.pathname === '/api/data' && request.method === 'GET') return json(await getData(env));
      if (request.method === 'POST' && ['/api/refresh', '/mcp'].includes(url.pathname)) {
        const origin = request.headers.get('Origin');
        if (origin !== null && origin !== url.origin) return json({message: '请求来源与网站不一致。'}, 403);
        if (!request.headers.get('Content-Type')?.includes('application/json')) return json({message: 'Expected application/json'}, 415);
        if (url.pathname === '/mcp') return await handleSparkMcp(request, env);
        const args = await request.json();
        const result = await refreshMonitor(env, {weekly: args?.weekly === true});
        return json(result, result.ok ? 200 : 503);
      }
    } catch {
      return json({message: '本次请求未完成。请稍后重试。'}, 500);
    }
    return json({message: '找不到页面。'}, 404);
  },
};
