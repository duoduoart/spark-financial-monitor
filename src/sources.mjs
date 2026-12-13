const api = 'https://data.spark.finance/api/v1/';
const isoDay = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const endpoints = {
  runRate: {path: 'financials', essential: true},
  incomeStatement: {path: 'financials/income-statement', essential: true},
  buybackFunding: {path: 'financials/buybacks/funding', essential: true},
  buybackSchedule: {path: 'financials/buybacks/schedule'},
  savings: {path: 'savings/products'},
  returns: {path: 'financials/returns/history'},
  spkToken: {path: 'spk/token'},
  spkSupply: {path: 'spk/token/holders'},
  spkStaking: {path: 'spk/staking'},
};

function number(value, field, nonnegative = false) {
  if (!Number.isFinite(value) || (nonnegative && value < 0)) {
    throw new TypeError(`Invalid or missing Spark field: ${field}`);
  }
  return value;
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError('Invalid or missing Spark observation timestamp');
  }
  return new Date(value).toISOString();
}

function periodOf(day) {
  if (!isoDay.test(day) || !day.endsWith('-01')) throw new TypeError('Invalid Spark accounting month');
  return day.slice(0, 7);
}

function sparkStatementCutoff(dataThrough, asOf) {
  if (!isoDay.test(dataThrough ?? '')) return null;
  const lastIncludedDay = Date.parse(dataThrough + 'T00:00:00Z');
  if (!Number.isFinite(lastIncludedDay)) return null;
  const cutoff = new Date(lastIncludedDay + 86_400_000);
  return cutoff.getTime() <= Date.parse(asOf) ? cutoff.toISOString() : null;
}

async function readEndpoint(config, request) {
  const url = new URL(config.path, api).href;
  const response = await request(url, {
    headers: {Accept: 'application/json'},
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const {data, meta} = await response.json();
  if (data == null) throw new TypeError('Spark did not provide a data payload');
  return {
    data,
    asOf: timestamp(meta?.asOf),
    dataThrough: isoDay.test(meta?.dataThrough ?? '') ? meta.dataThrough : null,
  };
}

function readRunRate(data) {
  const net = number(data.projectedNetRevenueUsd, 'projectedNetRevenueUsd');
  const opex = number(data.projectedOpexUsd, 'projectedOpexUsd', true);
  const surplus = number(data.projectedSurplusUsd, 'projectedSurplusUsd');
  if (Math.abs(net - opex - surplus) > 1) throw new Error('Spark run-rate amounts do not reconcile');
  const values = new Map((data.products ?? []).map(({product, netReturnsUsd}) => [product, netReturnsUsd]));
  const product = (name) => Number.isFinite(values.get(name)) ? values.get(name) : null;
  return {
    net, opex, surplus,
    sll: product('SLL'),
    distribution: product('Distribution Rewards'),
    lend: product('SparkLend'),
    curation: product('Curation Fees'),
    usdt: product('Savings USDT'),
  };
}

function readActuals({data, asOf, dataThrough}) {
  if (!Array.isArray(data) || !data.length) throw new TypeError('Spark income statement has no monthly amounts');
  const observedMonth = asOf.slice(0, 7);
  const cutoff = sparkStatementCutoff(dataThrough, asOf);
  const coveredMonth = cutoff === null ? observedMonth : dataThrough.slice(0, 7);
  const sizes = new Set();
  const grossFields = ['sllInterestIncomeUsd', 'sparklendReserveFactorUsd', 'distributionRewardsUsd', 'curationFeesUsd', 'otherRevenueUsd'];
  return data.flatMap((row) => {
    const period = periodOf(row.month);
    if (period > observedMonth || sizes.has(period)) throw new Error(`Unexpected Spark income period ${period}`);
    sizes.add(period);
    if (period > coveredMonth) return [];
    const gross = grossFields.reduce((sum, field) => sum + number(row[field], field), 0);
    const net = gross - number(row.costOfFundsUsd, 'costOfFundsUsd');
    const opex = number(row.operatingExpensesUsd, 'operatingExpensesUsd', true);
    const status = period === observedMonth && (!cutoff || cutoff.slice(0, 7) === period) ? 'mtd' : 'closed';
    return [{
      period, gross, net, opex, surplus: net - opex,
      buybacks: number(row.spkBuybacksUsd, 'spkBuybacksUsd', true),
      status, asOf, ...(status === 'mtd' && cutoff ? {cutoff} : {}),
    }];
  }).sort((a, b) => a.period.localeCompare(b.period));
}

function readTreasury({data, asOf}) {
  if (!Array.isArray(data) || !data.length) throw new TypeError('Spark buyback funding has no daily amounts');
  const latest = data.reduce((a, b) => (a.date < b.date ? b : a));
  if (!isoDay.test(latest.date) || latest.date > asOf.slice(0, 10)) throw new Error('Invalid Spark funding observation date');
  const funded = number(latest.totalUsdsFunded, 'totalUsdsFunded', true);
  const spent = number(latest.totalUsdsSpent, 'totalUsdsSpent', true);
  if (funded < spent) throw new Error('Spark buyback funding and spending do not reconcile');
  const reserve = number(latest.buybackTarget, 'buybackTarget', true);
  if (reserve === 0) throw new Error('Spark buyback funding reserve is zero');
  return {
    net: number(latest.subproxyValue, 'subproxyValue'),
    reserve, funded, spent, pending: funded - spent,
  };
}

function readSchedule(data) {
  if (!Array.isArray(data)) throw new TypeError('Invalid Spark monthly buyback schedule');
  return data.map((row) => ({
    period: periodOf(row.month),
    scheduledUsds: number(row.scheduledUsds, 'scheduledUsds', true),
    pendingUsds: number(row.pendingUsds, 'pendingUsds', true),
  })).sort((a, b) => a.period.localeCompare(b.period));
}

function readSavings({data, asOf}) {
  const vault = data.find((row) => row.product === 'spusdt');
  const sky = data.find((row) => row.product === 'susds');
  const tvl = number(vault?.tvlUsd, 'spUSDT TVL', true);
  const idle = number(vault?.idleUsd, 'idle USDT', true);
  if (idle > tvl) throw new Error('Idle funds exceed vault balance');
  return {asOf, tvl, idle, apy: number(vault.apy, 'spUSDT APY'), ssr: number(sky?.apy, 'sUSDS APY')};
}

function readSavingsReturns({data, asOf, dataThrough}) {
  const rows = data.filter((row) => row.product === 'Savings USDT');
  if (!rows.length) throw new Error('Savings USDT history unavailable');
  return {
    asOf, dataThrough,
    monthly: rows.map((row) => ({
      period: periodOf(row.month), value: number(row.netReturnsUsd, 'Savings USDT net returns'),
    })).sort((a, b) => a.period.localeCompare(b.period)),
  };
}

// Official API accounts in USD/USDS. Formatting on the published dashboard is rounded.
// Use per-endpoint timestamps because market and accounting sources refresh independently.
export async function fetchSparkSnapshot({request = fetch} = {}) {
  const names = Object.keys(endpoints);
  const results = await Promise.allSettled(names.map((name) => readEndpoint(endpoints[name], request)));
  const sourceStatus = {};
  const sources = {};
  names.forEach((name, index) => {
    const result = results[index];
    if (result.status === 'fulfilled') {
      sources[name] = result.value;
      sourceStatus[name] = {ok: true, asOf: result.value.asOf, dataThrough: result.value.dataThrough};
    } else {
      sourceStatus[name] = {ok: false, message: result.reason?.message ?? 'Spark source unavailable'};
    }
  });

  function decode(name, parser) {
    if (!sources[name]) return null;
    try {
      return parser(sources[name]);
    } catch (error) {
      sourceStatus[name] = {...sourceStatus[name], ok: false, message: error.message};
      return null;
    }
  }

  const runRate = decode('runRate', ({data}) => readRunRate(data));
  const actuals = decode('incomeStatement', readActuals);
  const treasury = decode('buybackFunding', readTreasury);
  const schedule = decode('buybackSchedule', ({data}) => readSchedule(data));
  const savings = decode('savings', readSavings);
  const savingsReturns = decode('returns', readSavingsReturns);
  const token = decode('spkToken', ({data}) => ({
    price: number(data.priceUsd?.value, 'priceUsd', true),
    circulating: number(data.circulatingSupply?.value, 'circulatingSupply', true),
  }));
  const totalSupply = decode('spkSupply', ({data}) => number(data.totalSupply, 'totalSupply', true));
  const staked = decode('spkStaking', ({data}) => number(data.totalStaked?.value, 'totalStaked', true));

  const essentials = names.filter((name) => endpoints[name].essential);
  const missing = essentials.filter((name) => !sourceStatus[name].ok);
  if (missing.length) {
    throw Object.assign(new Error(`Spark data is incomplete: ${missing.join(', ')}`), {sourceStatus});
  }
  if (schedule !== null) {
    treasury.officialMonthly = schedule;
    treasury.scheduleAsOf = sources.buybackSchedule.asOf;
  }
  const asOf = essentials.map((name) => sources[name].asOf).sort().at(-1);
  const market = {
    price: token?.price ?? null,
    circulating: token?.circulating ?? null,
    fdv: token !== null && totalSupply !== null ? token.price * totalSupply : null,
    staked,
  };
  return {snapshot: {asOf, runRate, treasury, market, savings, savingsReturns}, actuals, sourceStatus};
}
