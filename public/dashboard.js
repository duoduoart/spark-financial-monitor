const byId = (id) => document.getElementById(id);
const available = Number.isFinite;
const smallNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const names = { surplus: '协议盈余', net: '净收益', gross: '毛收入', buybacks: '回购成交' };

const chart = byId('chart');
const tooltip = byId('tooltip');
const chooser = byId('vintage');
let state = null;
let metric = 'surplus';
let chartRows = [];
let chartCoordinates = null;
let customPosition = false;

function format(value, unit = '美元') {
  if (!available(value)) return '—';
  const sign = value < 0 ? '−' : '';
  const absolute = Math.abs(value);
  if (absolute >= 1e8) return sign + smallNumber.format(absolute / 1e8) + ' 亿' + unit;
  if (absolute >= 1e4) return sign + smallNumber.format(absolute / 1e4) + ' 万' + unit;
  return sign + smallNumber.format(absolute) + ' ' + unit;
}

function date(value) {
  const time = Date.parse(value);
  return available(time) ? timestamp.format(time) : '—';
}

function put(id, content, signed) {
  const element = byId(id);
  element.textContent = content;
  element.classList.toggle('negative', available(signed) && signed < 0);
  element.classList.toggle('positive', available(signed) && signed > 0);
}

function textCell(row, text, color) {
  const cell = row.insertCell();
  cell.textContent = text;
  if (available(color) && color !== 0) cell.className = color < 0 ? 'negative' : 'positive';
  return cell;
}

function latest(list) {
  return list?.at(-1) ?? null;
}

function selectedVintage() {
  return state?.vintages.find((entry) => entry.asOf === chooser.value);
}

function latestActuals() {
  const byPeriod = new Map();
  for (const actual of state?.actuals ?? []) {
    if (!byPeriod.has(actual.period) || Date.parse(actual.asOf) >= Date.parse(byPeriod.get(actual.period).asOf)) {
      byPeriod.set(actual.period, actual);
    }
  }
  return byPeriod;
}

function through(row) {
  if (!row) return '';
  const end = Date.parse(row.cutoff);
  return available(end) ? new Date(end - 1).toISOString().slice(0, 10) : row.asOf.slice(0, 10);
}

function money(value, compact = false) {
  return format(value, compact ? '' : metric === 'buybacks' ? ' USDS' : '美元');
}

function signedMoney(value) {
  return (value > 0 ? '+' : '') + money(value, true);
}

function renderValues(id, entries) {
  const group = byId(id);
  group.replaceChildren();
  for (const [title, value, signed] of entries) {
    const item = document.createElement('div');
    const label = document.createElement('span');
    label.className = 'small';
    label.textContent = title;
    const field = document.createElement('strong');
    field.textContent = value;
    if (signed) field.className = signed < 0 ? 'negative' : 'positive';
    item.append(label, field);
    group.append(item);
  }
}

function samePeriod(actual, version) {
  if (!actual) return null;
  const points = state.comparable.find((row) => row.period === actual.period && row.asOf === actual.asOf)?.points;
  return points?.find((point) => available(point[metric]) && (!version || point.asOf === version.asOf));
}

function comparisonRow(period, actual, vintage) {
  const prior = samePeriod(actual, vintage);
  const point = (vintage ?? latest(state.vintages))?.points.find((row) => row.period === period);
  const closed = actual?.status === 'closed';
  const projection = closed ? prior?.[metric] : point?.[metric];
  const value = actual?.[metric];
  const expected = prior?.[metric];
  const delta = available(value) && available(expected) ? value - expected : null;
  return {period, actual, projection, expected, value, delta, baseline:prior?.asOf, closed};
}

let focusIndex = null;
function renderChartData() {
  const version = selectedVintage();
  const actuals = latestActuals();
  const points = (version ?? latest(state.vintages))?.points ?? [];
  const periods = [...new Set([...actuals.keys(), ...points.map((p) => p.period)])].sort();
  const rows = periods.map((period) => comparisonRow(period, actuals.get(period), version));
  const current = rows.find((row) => row.period === state.summary.actual?.period);
  const anchor = version?.points[0]?.period ?? current?.period;
  const anchorIndex = Math.max(0, periods.indexOf(anchor));
  const start = Math.max(0, Math.min(anchorIndex - 8, periods.length - 12));
  chartRows = rows.slice(start, start + 12);
  focusIndex = null;
  tooltip.hidden = true;
  put('unit', metric === 'buybacks' ? '万 USDS' : '万美元');
  if (current) {
    const row = version && !points.some((point) => point.period === current.period)
      ? rows.findLast((candidate) => points.some((p) => p.period === candidate.period) && candidate.actual) ?? current
      : current;
    put('cutoff-label', row.closed ? row.period + ' 整月' : '截至 ' + through(row.actual) + ' UTC');
    put('basis', row.baseline ? date(row.baseline) + ' 同期基线' : '该截止日前暂无可比预测');
    renderValues('score', [
      [version ? '该版整月预测' : row.closed ? '原整月预测' : '最新整月预测', money(row.projection,true)],
      ['同期预测', money(row.expected,true)],
      ['同期实际', money(row.value,true),row.value],
      ['实际减预测',signedMoney(row.delta),row.delta],
    ]);
  }
  const body = byId('month-rows');
  body.replaceChildren();
  for (const record of [...rows].reverse()) {
    const row = body.insertRow();
    textCell(row, record.period + (record.actual?.status === 'mtd' ? ' · 月内' : ''));
    textCell(row, money(record.projection));
    textCell(row, money(record.expected));
    textCell(row, money(record.value), record.value);
    textCell(row, signedMoney(record.delta),record.delta);
  }
  const note = version?.assumptions ?? latest(state.vintages)?.assumptions;
  put('forecast-note', (version ? '' : '已结账月份使用首个可比预测，当前和未来月份用最新整月预测。') + (note ?? ''));
  drawChart();
}

function drawChart() {
  const bounds = chart.getBoundingClientRect();
  const width = bounds.width;
  const height = bounds.height;
  if (!width || !height || !chartRows.length) return;
  const ratio = window.devicePixelRatio || 1;
  chart.width = Math.round(width * ratio);
  chart.height = Math.round(height * ratio);
  const context = chart.getContext('2d');
  context.scale(ratio, ratio);
  context.font = '12px system-ui, sans-serif';
  const values = chartRows.flatMap((row) => [row.projection,row.value]).filter(available);
  if (!values.length) {
    context.fillStyle = '#bcc4dd';
    context.fillText('暂无该指标的数据', 18, height/2);
    chartCoordinates = null;
    return;
  }
  const min = Math.min(0,...values) / 10000;
  const max = Math.max(0,...values) / 10000;
  const roughStep = Math.max((max-min)/4,.01);
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const tick = [1,1.5,2,2.5,3,4,5,6,8,10].find((size) => size*magnitude >= roughStep) * magnitude;
  const high = Math.max(1, Math.ceil(max/tick));
  const low = Math.floor(min/tick);
  const left = width < 490 ? 39 : 53;
  const top = 18;
  const bottom = height - 34;
  const step = (width - left - 9) / chartRows.length;
  const x = (index) => left + (index + .5) * step;
  const y = (amount) => top + (high - amount / 10000 / tick) / (high-low) * (bottom-top);
  chartCoordinates = {padLeft:left, step};
  context.textAlign = 'right';
  for (let line=low; line<=high; line++) {
    const level = y(line*tick*10000);
    context.fillStyle = '#a5aec5';
    context.fillText(Number((line*tick).toFixed(3)).toLocaleString('zh-CN'),left-7, level+4);
    context.fillStyle = line===0 ? '#59627d' : '#30364a';
    context.fillRect(left,level,width-left-6,1);
  }
  const openIndex = chartRows.findIndex((row) => row.actual?.status === 'mtd');
  const selected = focusIndex ?? openIndex;
  if (selected >= 0) {
    context.fillStyle = '#b8a6ff10';
    context.fillRect(x(selected)-step/2,top,step,bottom-top);
    context.fillStyle = '#aca0dc75';
    context.fillRect(x(selected),top,1,bottom-top);
  }
  function drawSeries(key, color, forecast) {
    let previous = null;
    const gradient = context.createLinearGradient(0,top,0,bottom);
    gradient.addColorStop(0,'#61e8c133');
    gradient.addColorStop(1,'#61e8c101');
    chartRows.forEach((row,index) => {
      const value = row[key];
      if (!available(value)) { previous = null; return; }
      const hollow = !forecast && !row.closed;
      const px = x(index), py = y(value);
      if (previous && !hollow) {
        if (!forecast) {
          context.beginPath();
          context.moveTo(previous.x,y(0));
          context.lineTo(previous.x,previous.y);
          context.lineTo(px,py);
          context.lineTo(px,y(0));
          context.fillStyle = gradient;
          context.fill();
        }
        context.setLineDash(forecast ? [5,4] : []);
        context.beginPath();
        context.moveTo(previous.x,previous.y);
        context.lineTo(px,py);
        context.strokeStyle = color;
        context.lineWidth = 2.2;
        context.stroke();
        context.setLineDash([]);
      }
      previous = hollow ? null : {x:px,y:py};
    });
    chartRows.forEach((row,index) => {
      if (!available(row[key])) return;
      const hollow = !forecast && !row.closed;
      context.beginPath();
      context.arc(x(index),y(row[key]),index===selected ? 4.6 : 3.35,0,Math.PI*2);
      context.fillStyle = hollow ? '#181b28' : color;
      context.fill();
      context.lineWidth = hollow ? 2.2 : 1.2;
      context.strokeStyle = hollow ? color : '#181b28';
      context.stroke();
    });
  }
  drawSeries('value','#68e4c3',false);
  drawSeries('projection','#bba7ff',true);
  context.textAlign = 'center';
  const stride = Math.max(1,Math.ceil(43 / step));
  chartRows.forEach(({period}, index) => {
    if ((chartRows.length-1-index)%stride) return;
    const label = period.slice(2,4)+'/'+period.slice(-2);
    context.fillStyle = selected === index ? '#e3ddff' : '#aeb6ce';
    context.fillText(label,x(index),height-10);
  });
}

function clearChartFocus() {
  tooltip.hidden = true;
  focusIndex = null;
  drawChart();
}

function showMonth(index) {
  const row = chartRows[index];
  if (!row || !chartCoordinates) return clearChartFocus();
  focusIndex = index;
  drawChart();
  const lines = [row.period + ' · ' + names[metric], '整月预测  ' + money(row.projection)];
  if (row.actual) {
    if (!row.closed) lines.push('累计至 ' + through(row.actual) + ' UTC');
    lines.push('实际  ' + money(row.value));
    if (available(row.delta)) lines.push('同期预测  ' + money(row.expected), '偏差  ' + signedMoney(row.delta), '基线  ' + date(row.baseline));
  }
  tooltip.replaceChildren(...lines.map((line) => {
    const item = document.createElement('div');
    item.textContent = line;
    return item;
  }));
  tooltip.hidden = false;
  const center = chartCoordinates.padLeft + (index+.5)*chartCoordinates.step;
  tooltip.style.left = Math.max(1,center+tooltip.offsetWidth+15 < chart.clientWidth ? center+12 : center-tooltip.offsetWidth-12) + 'px';
}

function hoverChart(event) {
  if (!chartCoordinates) return;
  const cursor = event.clientX - chart.getBoundingClientRect().left;
  const index = Math.floor((cursor-chartCoordinates.padLeft)/chartCoordinates.step);
  if (index !== focusIndex) showMonth(index);
}
function renderHeadlines() {
  const {latest:snapshot, actual, eligibility, deltas} = state.summary;
  const surplus = snapshot.runRate.surplus;
  const current = actual?.status === 'mtd' ? actual : null;
  const change = deltas.runRateSurplus;
  const market = snapshot.market;
  put('snapshot', '快照 ' + date(snapshot.asOf) + ' 北京时间');
  put('spot',market.price > 0 ? '$' + market.price.toFixed(6) : '—');
  put('valuation',market.circulating > 0 && market.price > 0 ? '流通市值 ' + format(market.price*market.circulating) : '');
  put('headline-surplus', format(surplus),surplus);
  put('headline-surplus-note', available(change) ? '较上次 ' + (change>0 ? '+' : '') + format(change) : '按近期条件外推',change);
  put('headline-mtd',format(current?.surplus),current?.surplus);
  put('headline-mtd-note',current ? '截至 '+ through(current) + ' UTC' : '等待当月财报');
  put('headline-pending',format(snapshot.treasury.pending,' USDS'));
  put('headline-pending-note','累计成交 ' + format(snapshot.treasury.spent,' USDS'));
  put('headline-eligible',format(eligibility,' USDS'));
}

function definitions(id, values) {
  const root = byId(id);
  root.replaceChildren();
  for (const [label,value,sign] of values) {
    const name = document.createElement('dt');
    const amount = document.createElement('dd');
    name.textContent = label;
    amount.textContent = value;
    if (sign) amount.className = sign < 0 ? 'negative' : 'positive';
    root.append(name,amount);
  }
}

function daysInMonth(period) {
  const [year,month] = period.split('-').map(Number);
  return new Date(Date.UTC(year,month,0)).getUTCDate();
}

function renderFunding() {
  const {actual,latest:snapshot,forecast} = state.summary;
  const month = snapshot.asOf.slice(0,7);
  const current = actual?.period === month ? actual : null;
  const plan = forecast.points.filter((p) => available(p.buybacks));
  const monthly = plan.find((point) => point.period === month)?.buybacks;
  const progress = monthly > 0 && available(current?.buybacks) ? current.buybacks/monthly : null;
  put('execution-month',month + ' 成交进度');
  put('execution-rate',available(progress) ? (progress*100).toFixed(1)+'%' : '—');
  byId('execution-fill').style.width = Math.min((progress ?? 0)*100,100)+'%';
  put('executed','已买 ' + format(current?.buybacks,''));
  put('scheduled','排期 ' + format(monthly,''));
  const body = byId('plan');
  body.replaceChildren();
  for (const point of plan) {
    const row = body.insertRow();
    textCell(row,point.period);
    textCell(row,format(point.buybacks,''));
    textCell(row,format(point.buybacks/daysInMonth(point.period),''));
  }
  const hasOfficial = plan.some((point) => available(point.buybacksOfficial));
  const proposed = forecast.points.reduce((sum,point) => sum + (point.buybacksProposed ?? 0),0);
  const source = hasOfficial ? '优先使用官方排期。' : '按已拨款批次测算。';
  put('plan-note', plan.length ? source+'日均按整月天数折算，实际执行速度可能变化。'
    + (proposed>0 ? '另有待拨款 '+format(proposed,' USDS')+'。' : '') : '暂未取得可用排期。');
  const t = snapshot.treasury;
  definitions('cash', [
    ['国库可用净余额',format(t.net,'')],['准备金门槛',format(t.reserve,'')],
    ['超出准备金',format(available(t.net)&&available(t.reserve) ? t.net-t.reserve : null,'')],
    ['累计已拨款',format(t.funded,'')],['累计已成交',format(t.spent,'')],
  ]);
}

function renderSavings() {
  const {latest:snapshot} = state.summary;
  const savings = snapshot.savings;
  const history = snapshot.savingsReturns;
  const month = snapshot.asOf.slice(0,7);
  const mtd = history?.monthly.find((row) => row.period === month);
  const annual = snapshot.runRate.usdt;
  const covered = history?.dataThrough?.slice(0,7) === month ? history.dataThrough : null;
  const idle = savings?.tvl > 0 ? savings.idle/savings.tvl : null;
  const pct = (value) => available(value) ? (value*100).toFixed(2)+'%' : '—';
  renderValues('savings-pair',[
    ['本月净贡献'+(covered ? ' · 至 '+covered.slice(5) : ''),format(mtd?.value),mtd?.value],
    ['年化净贡献',format(annual),annual],
  ]);
  byId('idle-fill').style.width = (idle ?? 0)*100+'%';
  put('idle-label','闲置 ' + pct(idle) + ' · ' + format(savings?.idle));
  put('tvl-label','存款 ' + format(savings?.tvl));
  definitions('savings-info',[
    ['储户年收益率',pct(savings?.apy)],['Sky 储蓄利率',pct(savings?.ssr)],
    ['储户与 Sky 利差',savings ? Math.round((savings.apy-savings.ssr)*10000)+' 个基点' : '—'],
  ]);
  const saving = savings?.tvl * .0025;
  put('sensitivity',available(saving) ? '若存款规模不变，储户利率下调 0.25 个百分点，每年可少付约 '+format(saving)+'。' : '暂缺存款快照，无法测算利率变化的影响。');
  const body = byId('usdt-history');
  body.replaceChildren();
  for (const record of (history?.monthly ?? []).slice(-6).reverse()) {
    const row = body.insertRow();
    const open = record.period === month;
    const days = open ? Number(covered?.slice(-2)) : daysInMonth(record.period);
    textCell(row,record.period+(open ? ' · 月内' : ''));
    textCell(row,format(record.value),record.value);
    textCell(row,format(days>0 ? record.value/days : null));
  }
}

function renderDrivers() {
  const snapshot = latest(state.snapshots);
  const drivers = [
    ['SLL 流动性层', 'sll'], ['分销奖励', 'distribution'], ['SparkLend', 'lend'], ['资产策展', 'curation'], ['Savings USDT', 'usdt'],
  ];
  const amount = snapshot?.runRate ?? {};
  const largest = Math.max(1, ...drivers.map(([, key]) => Math.abs(amount[key] ?? 0)));
  const group = byId('drivers');
  group.replaceChildren();
  for (const [label, key] of drivers) {
    const row = document.createElement('div');
    row.className = 'driver';
    const name = document.createElement('span');
    name.textContent = label;
    const track = document.createElement('span');
    track.className = 'driver-track';
    const bar = document.createElement('span');
    bar.className = amount[key] < 0 ? 'driver-bar cost' : 'driver-bar';
    bar.style.width = (Math.abs(amount[key] ?? 0) / largest * 100) + '%';
    track.append(bar);
    const value = document.createElement('strong');
    value.textContent = format(amount[key]);
    if (amount[key] < 0) value.className = 'negative';
    const previous = state.summary.previous?.runRate?.[key];
    if (available(previous) && available(amount[key])) {
      const change = amount[key]-previous;
      const diff = document.createElement('small');
      diff.className = change < 0 ? 'negative' : 'positive';
      diff.textContent = '较上次 '+(change>0 ? '+' : '')+format(change,'');
      value.append(diff);
    }
    row.append(name, track, value);
    group.append(row);
  }
  definitions('reconcile',[
    ['年化净收益',format(amount.net)], ['运营预算',format(amount.opex)], ['年化协议盈余',format(amount.surplus),amount.surplus],
  ]);
  const closed = [...latestActuals().values()].filter((row) => row.status === 'closed')
    .sort((a, b) => a.period.localeCompare(b.period)).slice(-12);
  const sum = (field) => closed.every((row) => available(row[field])) ? closed.reduce((total, row) => total + row[field], 0) : null;
  put('revenue-ttm', closed.length === 12 ? closed[0].period + ' 至 ' + closed.at(-1).period + ' · 毛收入 ' + format(sum('gross'))
    + ' · 实际盈余 ' + format(sum('surplus')) : '');
}

function updatePosition() {
  const entry = byId('entry').valueAsNumber;
  const exit = byId('exit').valueAsNumber;
  const reward = byId('reward').valueAsNumber / 100;
  const capitalRisk = byId('risk').valueAsNumber;
  const valid = [entry, exit, reward].every(available) && entry > 0 && exit >= 0 && reward >= 0;
  const outcome = valid ? exit / entry * (1 + reward) - 1 : null;
  const pct = available(outcome) ? (outcome > 0 ? '+' : '') + (outcome * 100).toFixed(1) + '%' : '—';
  const maximum = outcome < 0 && available(capitalRisk) && capitalRisk >= 0 ? capitalRisk / -outcome : null;
  put('token-gain',valid ? smallNumber.format(reward*10000)+' 枚' : '—');
  put('position-return', pct, outcome);
  put('position-limit', available(maximum) ? format(maximum) : available(outcome) && outcome >= 0 ? '该情景无亏损' : '—');
  put('position-break-even', valid ? (entry / (1 + reward)).toFixed(5) + ' 美元' : '—');
}

function renderPosition() {
  const snapshot = latest(state.snapshots);
  const market = snapshot?.market ?? {};
  const price = market.price;
  const cap = available(price) && available(market.circulating) ? price * market.circulating : null;
  const surplus = snapshot?.runRate?.surplus;
  const fdvMultiple = available(market.fdv) && surplus > 0 ? (market.fdv / surplus).toFixed(1) + ' 倍' : '—';
  put('market', '流通市值 ' + format(cap) + ' · FDV ' + format(market.fdv) + ' · FDV / 年化盈余 ' + fdvMultiple);
  const fundedMonths = latest(state.vintages)?.points?.filter((point) => available(point.buybacks) && point.buybacks > 0) ?? [];
  const nextFunding = fundedMonths.find((point) => point.period > (snapshot?.asOf ?? '').slice(0, 7));
  const stakingProjection = available(nextFunding?.buybacks) && price > 0 && market.staked > 0
    ? nextFunding.buybacks / price * .7 * .97 / market.staked : null;
  const rewardButton = byId('apply-reward');
  rewardButton.disabled = !available(stakingProjection);
  rewardButton.textContent = available(stakingProjection) ? '代入单期质押增量 ' + (stakingProjection * 100).toFixed(2) + '%' : '暂缺质押估算';
  rewardButton.onclick = () => {
    if (!available(stakingProjection)) return;
    customPosition = true;
    byId('reward').value = (stakingProjection * 100).toFixed(2);
    updatePosition();
  };
  const estimate = available(stakingProjection) ? '按 ' + nextFunding.period + ' 回购金额、当前币价及质押量，估算下一期奖励。按 70% 分配、3% 活动费计算。' : '';
  put('position-note', estimate + '默认情景按币价下跌 30%、零质押增量、可承受亏损 1,000 美元测算。上限仅适用于所填情景。');
  if (!customPosition) {
    byId('entry').value = price > 0 ? price.toFixed(7) : '';
    byId('exit').value = price > 0 ? (price * .7).toFixed(7) : '';
    byId('reward').value = 0;
    byId('risk').value = 1000;
  }
  updatePosition();
}

function renderJournal() {
  const rows = byId('journal-rows');
  rows.replaceChildren();
  const logs = new Map((state.runs ?? []).map((run) => [run.asOf, run]));
  for (const snapshot of [...state.snapshots].reverse().slice(0, 12)) {
    const row = rows.insertRow();
    const observed = [...state.actuals].reverse().find((actual) => actual.status === 'mtd'
      && actual.period === snapshot.asOf.slice(0, 7) && Date.parse(actual.asOf) <= Date.parse(snapshot.asOf));
    const expected = state.comparable?.find((item) => item.period === observed?.period && item.asOf === observed?.asOf)
      ?.points.find((point) => available(point.surplus))?.surplus;
    const difference = available(expected) && available(observed?.surplus) ? observed.surplus - expected : null;
    textCell(row, date(snapshot.asOf));
    textCell(row, format(snapshot.runRate?.surplus), snapshot.runRate?.surplus);
    textCell(row, format(observed?.surplus), observed?.surplus);
    textCell(row, (difference > 0 ? '+' : '') + format(difference), difference);
    textCell(row, format(snapshot.treasury?.pending, ' USDS'));
    textCell(row, logs.has(snapshot.asOf) ? '已取得来源' : '研究快照');
  }
  const failure = state.runs?.[0]?.ok === false ? state.runs[0] : null;
  if (failure) {
    const row = rows.insertRow(0);
    textCell(row, date(failure.asOf));
    textCell(row, '—');
    textCell(row, '—');
    textCell(row, '—');
    textCell(row, '—');
    textCell(row, '来源本次未更新');
  }
  const alerts = state.summary?.alerts ?? [];
  put('journal-status', alerts.length ? alerts.map((item) => typeof item === 'string' ? item : item.message).filter(Boolean).join(' · ') : '');
}

function render() {
  const prior = chooser.value;
  chooser.replaceChildren(new Option('滚动预测', ''));
  for (const vintage of [...state.vintages].reverse()) {
    const option = document.createElement('option');
    option.value = vintage.asOf;
    option.textContent = date(vintage.asOf) + (vintage.kind === 'dated-estimate' ? ' · 历史基线' : ' · 校准');
    chooser.append(option);
  }
  if ([...chooser.options].some((option) => option.value === prior)) chooser.value = prior;
  renderHeadlines();
  renderDrivers();
  renderSavings();
  renderFunding();
  renderPosition();
  renderJournal();
  renderChartData();
}

async function load() {
  const response = await fetch('/api/data', {cache: 'no-store'});
  if (!response.ok) throw new Error('页面数据暂不可用。');
  state = await response.json();
  render();
}

byId('metric-tabs').addEventListener('click', (event) => {
  const next = event.target.closest('button[data-metric]');
  if (!next) return;
  metric = next.dataset.metric;
  for (const button of byId('metric-tabs').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === next));
  renderChartData();
});
chooser.addEventListener('change', renderChartData);
chart.addEventListener('pointermove', hoverChart);
chart.addEventListener('pointerdown', hoverChart);
chart.addEventListener('pointerleave', (event) => { if (event.pointerType !== 'touch') clearChartFocus(); });
chart.addEventListener('blur',clearChartFocus);
chart.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') clearChartFocus();
  if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  const start = focusIndex ?? Math.max(0,chartRows.findIndex((row) => row.actual?.status === 'mtd'));
  showMonth(Math.max(0,Math.min(chartRows.length-1,start + (event.key === 'ArrowLeft' ? -1 : 1))));
});
new ResizeObserver(drawChart).observe(chart);
for (const id of ['entry','exit','reward','risk']) byId(id).addEventListener('input', () => {
  customPosition = true;
  updatePosition();
});
byId('reset').addEventListener('click',() => {
  if (!state) return;
  customPosition = false;
  renderPosition();
});
byId('refresh').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = '检查中…';
  try {
    const response = await fetch('/api/refresh', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
    const result = await response.json();
    await load();
    put('refresh-message', result.message ?? '已检查最新资料。');
  } catch {
    put('refresh-message', '这次无法检查来源。上一次可核验的数据仍可查看。');
  } finally {
    button.disabled = false;
    button.textContent = '刷新数据';
  }
});
load().catch((error) => put('snapshot', error.message));
