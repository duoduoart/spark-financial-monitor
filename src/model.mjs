// Monetary values use USD or USDS and tokens use SPK. Periods follow the UTC calendar.
// The data file holds actuals, snapshots and forecast vintages. Null means unavailable.
const day = 86_400_000;
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const calendarDays = 365;
const asOfDec12 = '2026-12-12T11:50:00Z';

function monthOf(date) {
  return new Date(date).toISOString().slice(0, 7);
}

function startOf(period) {
  return Date.parse(`${period}-01T00:00:00Z`);
}

function nextMonth(time, count = 1) {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1);
}

function stamp(value, name = 'asOf') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${name} must be an ISO timestamp with a timezone`);
  }
  return new Date(value).toISOString();
}

function amount(value, field, nonnegative = false) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || (nonnegative && value < 0)) {
    throw new TypeError(`${field} must be a ${nonnegative ? 'nonnegative ' : ''}finite number or null`);
  }
  return value;
}

function section(value, fields, positiveFields = []) {
  if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
    throw new TypeError('Snapshot sections must be objects or null');
  }
  return Object.fromEntries(fields.map((field) => [field, amount(value?.[field], field, positiveFields.includes(field))]));
}

function validateSchedules(schedules) {
  if (schedules == null) return null;
  if (typeof schedules !== 'object' || Array.isArray(schedules)) throw new TypeError('treasury.schedules must be an object');
  return Object.fromEntries(['formal', 'rollover', 'orders'].flatMap((name) => {
    const tranches = schedules[name];
    if (tranches == null) return [];
    if (!Array.isArray(tranches)) throw new TypeError(`Schedule ${name} must be an array`);
    return [[name, tranches.map((tranche) => {
      const usds = amount(tranche?.usds, 'tranche.usds', true);
      const days = amount(tranche?.days, 'tranche.days', true);
      if (!days || usds == null) throw new TypeError('Tranches require USDS and a positive duration');
      return { usds, start: stamp(tranche.start, 'tranche.start'), days };
    })]];
  }));
}

function validateOfficialMonthly(rows) {
  if (rows == null) return null;
  if (!Array.isArray(rows)) throw new TypeError('treasury.officialMonthly must be an array');
  const periods = new Set();
  return rows.map((row) => {
    if (!monthPattern.test(row?.period) || periods.has(row.period)) throw new TypeError('Official schedule periods must be unique YYYY-MM values');
    periods.add(row.period);
    return {
      period: row.period,
      scheduledUsds: amount(row.scheduledUsds, 'scheduledUsds', true),
      pendingUsds: amount(row.pendingUsds, 'pendingUsds', true),
    };
  });
}

export function validateSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('A snapshot must be an object');
  const runRate = section(input.runRate, ['net', 'opex', 'surplus', 'sll', 'distribution', 'lend', 'curation', 'usdt'], ['opex']);
  if (runRate.net !== null && runRate.opex !== null && runRate.surplus === null) runRate.surplus = runRate.net - runRate.opex;
  const treasury = section(input.treasury, ['net', 'reserve', 'funded', 'spent', 'pending'], ['reserve', 'funded', 'spent', 'pending']);
  if (treasury.funded !== null && treasury.spent !== null && treasury.pending === null && treasury.funded >= treasury.spent) {
    treasury.pending = treasury.funded - treasury.spent;
  }
  treasury.schedules = validateSchedules(input.treasury?.schedules);
  treasury.officialMonthly = validateOfficialMonthly(input.treasury?.officialMonthly);
  treasury.scheduleAsOf = input.treasury?.scheduleAsOf == null ? null : stamp(input.treasury.scheduleAsOf, 'treasury.scheduleAsOf');
  const marketFields = ['price', 'circulating', 'fdv', 'staked'];
  return {
    asOf: stamp(input.asOf),
    runRate,
    treasury,
    market: section(input.market, marketFields, marketFields),
    savings: input.savings ?? null,
    savingsReturns: input.savingsReturns ?? null,
  };
}

export function eligibleBuyback(net, reserve) {
  if (!Number.isFinite(net) || !Number.isFinite(reserve) || reserve <= 0) return null;
  return 0.25 * Math.max(0, Math.min(net, reserve * 2) - reserve) + Math.max(0, net - reserve * 2);
}

function visibleActuals(rows, cutoff) {
  const byMonth = new Map();
  for (const row of rows ?? []) {
    if (!monthPattern.test(row.period) || !Number.isFinite(Date.parse(row.asOf)) || Date.parse(row.asOf) > cutoff) continue;
    const prior = byMonth.get(row.period);
    if (!prior || Date.parse(prior.asOf) <= Date.parse(row.asOf)) byMonth.set(row.period, row);
  }
  return [...byMonth.values()].sort((a, b) => a.period.localeCompare(b.period));
}

// Statement observation time determines when the report was available. Its accounting cutoff
// determines which days the reported amounts cover and which forecasts may be scored.
function statementCutoff(row) {
  const started = startOf(row.period);
  const closed = nextMonth(started);
  const observed = Date.parse(row.asOf);
  const fallback = Math.min(observed, closed);
  const value = row.cutoff;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) return fallback;
  const through = Date.parse(value);
  if (!Number.isFinite(through) || through % day !== 0 || through < started || through > fallback) return fallback;
  if (row.status === 'closed' && through !== closed) return fallback;
  return through;
}

function trailingDaily(actuals, periodsBefore, field) {
  const closed = actuals
    .filter((row) => row.status === 'closed' && row.period < periodsBefore && Number.isFinite(row[field]))
    .slice(-3);
  if (closed.length < 2) return null;
  const rates = closed.map((row) => {
    const start = startOf(row.period);
    return row[field] / ((nextMonth(start) - start) / day);
  }).sort((a, b) => a - b);
  const midpoint = Math.floor(rates.length / 2);
  return rates.length % 2 ? rates[midpoint] : (rates[midpoint - 1] + rates[midpoint]) / 2;
}

function calibratedDailySurplus(runRate, trailingDaily) {
  if (!Number.isFinite(runRate)) return trailingDaily;
  const forwardDaily = runRate / calendarDays;
  if (trailingDaily === null) return forwardDaily;
  const maximumAdjustment = Math.abs(forwardDaily) * 0.25;
  const proposedAdjustment = (trailingDaily - forwardDaily) * 0.25;
  const adjustment = Math.max(-maximumAdjustment, Math.min(maximumAdjustment, proposedAdjustment));
  return forwardDaily + adjustment;
}

function fundedSchedule(tranches, monthStart, monthEnd, since) {
  if (!tranches?.length) return null;
  let total = 0;
  for (const tranche of tranches) {
    const trancheStart = Date.parse(tranche.start);
    const trancheEnd = trancheStart + day * tranche.days;
    const overlap = Math.min(monthEnd, trancheEnd) - Math.max(monthStart, since, trancheStart);
    if (overlap > 0) total += tranche.usds * overlap / (day * tranche.days);
  }
  return total > 0 ? total : null;
}

function forecastBudget(tranches, monthStart, monthEnd, since, windowStart, pending) {
  const expected = fundedSchedule(tranches, monthStart, monthEnd, since);
  if (expected === null) return null;
  if (pending === null) return expected;
  const prior = fundedSchedule(tranches, windowStart, monthStart, since) ?? 0;
  return Math.min(expected, Math.max(0, pending - prior));
}

function withMTD(projected, actual) {
  if (projected === null) return null;
  return projected + (Number.isFinite(actual) ? actual : 0);
}

function estimateIncome(amount, actualTime, rate, start, end) {
  const hasActual = Number.isFinite(amount);
  const anchor = hasActual ? Math.max(start, actualTime) : start;
  if (!Number.isFinite(rate) || end < anchor) return null;
  return (hasActual ? amount : 0) + (end - anchor) / day * rate;
}

function officialBuybacksThrough(row, schedules, start, cutoff) {
  if (!Number.isFinite(row?.scheduledUsds)) return { amount: null, method: null };
  const end = nextMonth(start);
  const paths = schedules?.rollover?.length ? schedules.rollover : schedules?.formal;
  const monthlyModel = fundedSchedule(paths, start, end, start);
  if (monthlyModel !== null) {
    const throughModel = fundedSchedule(paths, start, cutoff, start) ?? 0;
    return { amount: row.scheduledUsds * throughModel / monthlyModel, method: 'official-cohort' };
  }
  const fraction = Math.max(0, Math.min(1, (cutoff - start) / (end - start)));
  return { amount: row.scheduledUsds * fraction, method: 'official-linear' };
}

function estimateThrough(period, cutoff, accrual) {
  const start = startOf(period);
  const end = Math.min(cutoff, nextMonth(start));
  const snapshotTime = Date.parse(accrual.snapshotAsOf);
  const actual = period === accrual.initialPeriod ? accrual.current : null;
  const actualTime = actual ? statementCutoff({ ...actual, period }) : null;
  const gross = estimateIncome(actual?.gross, actualTime, accrual.dailyGross, start, end);
  const net = estimateIncome(actual?.net, actualTime, accrual.dailyNet, start, end);
  const surplus = estimateIncome(actual?.surplus, actualTime, accrual.dailySurplus, start, end);
  // The schedule uses the funding snapshot. For the open month its fill cutoff must match the MTD data.
  const buybackCutoff = Number.isFinite(actual?.buybacks) ? Math.min(snapshotTime, actualTime) : snapshotTime;
  const windowStart = startOf(accrual.initialPeriod);
  const plans = accrual.schedules;
  const pending = accrual.pending;
  const formal = withMTD(forecastBudget(plans?.formal, start, end, buybackCutoff, windowStart, pending), actual?.buybacks);
  const rollover = withMTD(forecastBudget(plans?.rollover, start, end, buybackCutoff, windowStart, pending), actual?.buybacks);
  const orders = withMTD(forecastBudget(plans?.orders, start, end, buybackCutoff, windowStart, pending), actual?.buybacks);
  const paths = [formal, rollover].filter(Number.isFinite);
  const officialRow = accrual.officialMonthly?.find((row) => row.period === period);
  const official = officialBuybacksThrough(officialRow, plans, start, end);
  if (paths.length && official.amount !== null) paths.push(official.amount);
  return {
    period,
    gross,
    net,
    surplus,
    buybacks: official.amount ?? rollover ?? formal,
    buybackLow: paths.length ? Math.min(...paths) : null,
    buybackHigh: paths.length ? Math.max(...paths) : null,
    buybacksOrdered: orders,
    buybacksOfficial: official.amount,
    buybacksProposed: officialRow?.pendingUsds ?? null,
    buybacksForecastMethod: official.method ?? (paths.length ? 'funded-cohort' : null),
  };
}

// The estimate is a dated vintage. Callers should append it without rewriting older vintages.
export function buildForecast({ snapshot, actuals, asOf = snapshot?.asOf }) {
  const source = validateSnapshot(snapshot);
  const timestamp = stamp(asOf);
  const since = Date.parse(timestamp);
  const snapshotTime = Date.parse(source.asOf);
  if (snapshotTime > since) throw new RangeError('A forecast cannot use a future snapshot');
  const currentPeriod = monthOf(since);
  const initialMonth = startOf(currentPeriod);
  const observed = visibleActuals(actuals, since);
  const current = observed.find((row) => row.period === currentPeriod && row.status === 'mtd');
  const dailySurplus = calibratedDailySurplus(source.runRate.surplus, trailingDaily(observed, currentPeriod, 'surplus'));
  const dailyNet = Number.isFinite(dailySurplus) && Number.isFinite(source.runRate.opex)
    ? dailySurplus + source.runRate.opex / calendarDays
    : calibratedDailySurplus(source.runRate.net, trailingDaily(observed, currentPeriod, 'net'));
  // Freeze all inputs needed to score a future month-to-date actual on its own cutoff.
  const accrual = {
    initialPeriod: currentPeriod,
    snapshotAsOf: source.asOf,
    current: current ? {
      asOf: current.asOf,
      cutoff: new Date(statementCutoff(current)).toISOString(),
      gross: current.gross,
      net: current.net,
      surplus: current.surplus,
      buybacks: current.buybacks,
    } : null,
    dailySurplus,
    dailyNet,
    dailyGross: trailingDaily(observed, currentPeriod, 'gross'),
    schedules: source.treasury.schedules,
    officialMonthly: source.treasury.officialMonthly,
    scheduleAsOf: source.treasury.scheduleAsOf,
    pending: source.treasury.pending,
  };
  const points = Array.from({ length: 4 }, (_, offset) => {
    const start = nextMonth(initialMonth, offset);
    return estimateThrough(monthOf(start), nextMonth(start), accrual);
  });
  return {
    asOf: timestamp,
    kind: 'calibrated',
    assumptions: '协议盈余以官网年化值作基准，将距最近 2–3 个结账月日均盈余中位数的差距纳入 25%，调整幅度以官网年化值的 25% 为限。净收益按盈余加运营预算推算。毛收益采用最近 2–3 个已结账月的日均毛收益中位数，少于两个可用月时留空。当月各项以已披露实际为起点。回购主线优先用官网已排期月额，备选按 90 天拨款及 CoW 订单续单估计。月中比较用同版本的批次时间，缺失时才线性摊分。待拨款金额单列。',
    accrual,
    points,
  };
}

// The financial dashboard rounds each monthly amount independently. Preserve each reported series.
const closedMillions = [
  ['2025-12', 12.31, 3.18, 1.22, 1.95, 0],
  ['2026-01', 9.80, 2.71, 1.22, 1.48, 0],
  ['2026-02', 8.54, 2.08, 1.10, 0.976, 0],
  ['2026-03', 9.26, 2.05, 1.22, 0.829, 0.489],
  ['2026-04', 11.47, 1.60, 1.18, 0.420, 0.382],
  ['2026-05', 13.11, 1.49, 1.22, 0.268, 0.325],
  ['2026-06', 11.03, 1.76, 1.18, 0.573, 0.604],
  ['2026-07', 8.66, 2.07, 1.22, 0.849, 0.195],
  ['2026-08', 8.51, 1.61, 1.22, 0.387, 0.902],
  ['2026-09', 11.00, 1.85, 0.925, 0.927, 0.901],
  ['2026-10', 14.64, 2.19, 0.926, 1.26, 0.304],
  ['2026-11', 12.65, 2.18, 0.896, 1.28, 0.417],
];
const toDollars = (millions) => Math.round(millions * 1_000_000);
const actuals = [
  ...closedMillions.map(([period, gross, net, opex, surplus, buybacks]) => ({
    period, gross: toDollars(gross), net: toDollars(net), opex: toDollars(opex), surplus: toDollars(surplus),
    buybacks: toDollars(buybacks), status: 'closed', asOf: asOfDec12,
  })),
  { period: '2026-12', gross: 3_680_000, net: 292_000, opex: 343_000, surplus: -51_710, buybacks: 170_200, status: 'mtd', asOf: asOfDec12, cutoff: '2026-12-12T00:00:00Z' },
];

const snapshot = validateSnapshot({
  asOf: asOfDec12,
  runRate: {
    net: 12_949_721,
    opex: 10_900_000,
    surplus: 2_049_721,
    sll: 15_690_000,
    distribution: 6_430_000,
    lend: 871_000,
    curation: 15_000,
    usdt: -10_060_000,
  },
  treasury: {
    net: 38_552_578,
    reserve: 34_400_000,
    funded: 7_790_000,
    spent: 4_690_000,
    pending: 3_100_000,
    schedules: {
      formal: [
        { usds: 972_485, start: '2026-09-28T15:43:00Z', days: 90 },
        { usds: 341_970, start: '2026-10-29T14:01:00Z', days: 90 },
        { usds: 2_681_519.34, start: '2026-12-09T19:07:00Z', days: 90 },
      ],
      rollover: [
        { usds: 324_161.66, start: '2026-12-04T21:19:00Z', days: 30 },
        { usds: 227_980, start: '2026-12-04T21:20:00Z', days: 227 * 22_838 / 86_400 },
        { usds: 2_681_519.34, start: '2026-12-11T20:13:23Z', days: 90 },
      ],
      orders: [
        { usds: 324_161.66, start: '2026-12-04T21:19:00Z', days: 30 },
        { usds: 227_980, start: '2026-12-04T21:20:00Z', days: 227 * 22_838 / 86_400 },
        { usds: 893_839, start: '2026-12-11T20:13:23Z', days: 893 * 2_903 / 86_400 },
      ],
    },
  },
  market: { price: 0.0122, circulating: 3_586_148_202, fdv: 121_960_000, staked: 777_840_000 },
});

const dec3Time = '2026-12-03T04:50:57Z';
const dec3Point = {
  period: '2026-12',
  gross: null,
  net: 13_856_000 * 31 / calendarDays,
  surplus: 2_956_000 * 31 / calendarDays,
  buybacks: null,
  buybackLow: null,
  buybackHigh: null,
  buybacksOrdered: null,
};

export const seed = {
  actuals,
  snapshots: [
    validateSnapshot({
      asOf: dec3Time,
      runRate: { net: 13_856_000, opex: 10_900_000, surplus: 2_956_000, sll: 15_560_000, distribution: 2_000_000, lend: 774_000, curation: 18_000, usdt: -4_500_000 },
    }),
    snapshot,
  ],
  vintages: [
    { asOf: dec3Time, kind: 'dated-estimate', assumptions: '历史基线：12 月 3 日记录的官网年化净收益及协议盈余，按 12 月 31 天折算。', points: [dec3Point] },
    buildForecast({ snapshot, actuals }),
  ],
  sources: {
    financials: 'https://data.spark.finance/financials',
    income: 'https://dune.com/queries/6656710#results',
    buybacks: 'https://dune.com/queries/6656656#results',
    spk: 'https://data.spark.finance/spk',
    treasury: 'https://sky-atlas.io/#dfa483c7-5adb-480e-9f82-c97cf4d0f74e',
    governance: 'https://forum.skyeco.com/t/december-3-2026-proposed-changes-to-spark-for-upcoming-spell/28472',
    rules: 'https://docs.spark.finance/governance/spk-token',
    rewards: 'https://forum.skyeco.com/t/saep-27-update-subproxy-management-to-fund-stspk-staking-rewards-from-spk-buybacks/28563',
    cow: 'https://api.cow.fi/mainnet/api/v1/account/0x797b010e0babb493b8dedd6f6ce5cc72778c2bf3/orders?limit=25&offset=0',
  },
};

function difference(current, previous) {
  return Number.isFinite(current) && Number.isFinite(previous) ? current - previous : null;
}

function comparableForecasts(row, vintages) {
  const cutoff = statementCutoff(row);
  const closed = row.status === 'closed';
  const monthStart = startOf(row.period);
  const duration = nextMonth(monthStart) - monthStart;
  const comparables = [];
  for (const vintage of vintages) {
    if (Date.parse(vintage.asOf) >= cutoff) continue;
    const point = vintage.points.find((candidate) => candidate.period === row.period);
    if (!point) continue;
    if (closed) {
      comparables.push({ ...point, asOf: vintage.asOf });
    } else if (vintage.accrual) {
      comparables.push({ ...estimateThrough(row.period, cutoff, vintage.accrual), asOf: vintage.asOf });
    } else if (vintage.kind === 'dated-estimate') {
      const fraction = Math.max(0, Math.min(1, (cutoff - monthStart) / duration));
      comparables.push({
        asOf: vintage.asOf,
        net: Number.isFinite(point.net) ? point.net * fraction : null,
        surplus: Number.isFinite(point.surplus) ? point.surplus * fraction : null,
      });
    }
  }
  return comparables;
}

function addVariance(row, vintages) {
  const comparables = comparableForecasts(row, vintages);
  const gross = comparables.find((point) => Number.isFinite(point.gross));
  const net = comparables.find((point) => Number.isFinite(point.net));
  const surplus = comparables.find((point) => Number.isFinite(point.surplus));
  const buybacks = comparables.find((point) => Number.isFinite(point.buybacks));
  if (!gross && !net && !surplus && !buybacks) return null;
  return {
    period: row.period,
    status: row.status,
    asOf: row.asOf,
    cutoff: new Date(statementCutoff(row)).toISOString(),
    forecastAsOf: surplus?.asOf ?? net?.asOf ?? buybacks?.asOf ?? gross?.asOf,
    forecastAsOfByMetric: { gross: gross?.asOf ?? null, net: net?.asOf ?? null, surplus: surplus?.asOf ?? null, buybacks: buybacks?.asOf ?? null },
    expectedGross: gross?.gross ?? null,
    actualGross: row.gross,
    grossDelta: difference(row.gross, gross?.gross),
    expectedNet: net?.net ?? null,
    actualNet: row.net,
    netDelta: difference(row.net, net?.net),
    expectedSurplus: surplus?.surplus ?? null,
    actualSurplus: row.surplus,
    surplusDelta: difference(row.surplus, surplus?.surplus),
    expectedBuybacks: buybacks?.buybacks ?? null,
    actualBuybacks: row.buybacks,
    buybacksDelta: difference(row.buybacks, buybacks?.buybacks),
    buybacksForecastMethod: buybacks?.buybacksForecastMethod ?? null,
  };
}

export function monitorSummary(data) {
  const snapshots = [...(data?.snapshots ?? [])].sort((a, b) => Date.parse(a.asOf) - Date.parse(b.asOf));
  const latest = snapshots.at(-1) ?? null;
  const previous = snapshots.at(-2) ?? null;
  const vintages = [...(data?.vintages ?? [])].sort((a, b) => Date.parse(a.asOf) - Date.parse(b.asOf));
  const observed = visibleActuals(data?.actuals, Infinity);
  const actual = observed.at(-1) ?? null;
  const treasury = latest?.treasury;
  const eligibility = eligibleBuyback(treasury?.net, treasury?.reserve);
  const deltas = {
    runRateSurplus: difference(latest?.runRate?.surplus, previous?.runRate?.surplus),
    runRateNet: difference(latest?.runRate?.net, previous?.runRate?.net),
    usdt: difference(latest?.runRate?.usdt, previous?.runRate?.usdt),
    distribution: difference(latest?.runRate?.distribution, previous?.runRate?.distribution),
    reserveExcess: difference(difference(treasury?.net, treasury?.reserve), difference(previous?.treasury?.net, previous?.treasury?.reserve)),
    funded: difference(treasury?.funded, previous?.treasury?.funded),
  };
  const variances = observed.flatMap((row) => addVariance(row, vintages) ?? []);
  const alerts = [];
  const priorSurplus = previous?.runRate?.surplus;
  const currentSurplus = latest?.runRate?.surplus;
  if (deltas.runRateSurplus !== null && (Math.abs(deltas.runRateSurplus) >= 500_000 || Math.sign(priorSurplus) !== Math.sign(currentSurplus))) {
    alerts.push('协议年化盈余变化达 50 万美元，或由盈转亏、由亏转盈。');
  }
  if (Math.abs(deltas.reserveExcess) >= 1_000_000) alerts.push('超过准备金门槛的净余额变化达 100 万 USDS。');
  // The original research snapshot rounded total funding to the nearest 10,000 USDS.
  const fundingTolerance = previous?.asOf === snapshot.asOf ? 5_000 : 0;
  if (deltas.funded > fundingTolerance) alerts.push('累计回购拨款增加，需核对最新批次和排期。');
  const lastClose = variances.filter((row) => row.status === 'closed').at(-1);
  if (Math.abs(lastClose?.surplusDelta) >= 250_000) {
    alerts.push('已结账月盈余和预估偏差达 25 万美元。');
  }
  return { latest, previous, actual, forecast: vintages.at(-1) ?? null, eligibility, variances, deltas, alerts };
}
