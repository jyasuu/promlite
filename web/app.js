'use strict';
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
const SCRAPE = 15;
const PALETTE = ['#73bf69','#f2cc0c','#5794f2','#ff9830','#f2495c','#b877d9','#37872d','#e0b400','#1f60c4','#fa6400'];
const NAMED = {green:'#73bf69',yellow:'#fade2a',blue:'#5794f2',orange:'#ff9830',red:'#f2495c',purple:'#b877d9',text:'#ccccdc',transparent:'transparent'};
const color = (c, fallback) => { if (!c) return fallback; const base = c.replace(/^(super-light|light|semi-dark|dark)-/, ''); return NAMED[base] || c; };

let dash, vars = {}, open = new Set(), live = [], generation = 0, timer;

async function api(path, params) {
  const r = await fetch(path + (params ? '?' + new URLSearchParams(params) : ''));
  const j = await r.json();
  if (j.status === 'error') throw new Error(j.error);
  return j.data !== undefined ? j.data : j;
}

/* ---- variables ---- */
const rangeSecs = () => +$('range').value;
function interpolate(q, step = SCRAPE, display = false) {
  const all = { __rate_interval: Math.max(step + SCRAPE, 4 * SCRAPE) + 's', __interval: step + 's', __range: rangeSecs() + 's' };
  for (const [name, v] of Object.entries(vars)) all[name] = v.value === '$__all' ? (display ? 'All' : v.all) : v.value;
  return q.replace(/\$\{(\w+)(?::\w+)?\}|\$(\w+)/g, (m, a, b) => all[a || b] ?? m);
}

async function loadVars() {
  const box = $('vars'), url = new URLSearchParams(location.search);
  box.replaceChildren();
  const previous = vars; vars = {};
  const textOf = v => typeof v.query === 'string' ? v.query : v.query?.query || v.definition || '';
  // resolve variables after the ones their query refers to
  const pending = (dash.templating?.list || []).filter(v => v.type === 'query'), order = [...pending], controls = new Map();
  while (pending.length) {
    const ready = pending.findIndex(v => !pending.some(o => o !== v && new RegExp(`\\$\\{?${o.name}\\b`).test(textOf(v))));
    const v = pending.splice(Math.max(0, ready), 1)[0];
    const text = textOf(v);
    const m = /^label_values\((?:([\s\S]*),\s*)?(\w+)\)$/.exec((text || '').trim());
    if (!m) continue;
    const params = { end: Date.now() / 1000 };
    if (m[1]) params['match[]'] = interpolate(m[1]);
    const values = await api(`/api/v1/label/${m[2]}/values`, params);
    const select = el('select');
    if (v.includeAll) select.add(new Option('All', '$__all'));
    values.forEach(x => select.add(new Option(x, x)));
    const wanted = previous[v.name]?.value ?? url.get('var-' + v.name);
    if ([...select.options].some(o => o.value === wanted)) select.value = wanted;
    vars[v.name] = { value: select.value, all: v.allValue || '.*' };
    select.onchange = async () => { vars[v.name].value = select.value; await loadVars(); render(); };
    const label = el('label', '', (v.label || v.name) + ' ');
    label.append(select); controls.set(v, label);
  }
  order.forEach(v => controls.has(v) && box.append(controls.get(v)));
}

/* ---- formatting ---- */
function scaled(v, base, units) {
  let i = 0;
  while (Math.abs(v) >= base && i < units.length - 1) { v /= base; i++; }
  return +v.toPrecision(3) + ' ' + units[i];
}
function format(v, unit, decimals) {
  if (v == null || Number.isNaN(v)) return 'N/A';
  const si = suffix => scaled(v, 1000, ['', 'K', 'M', 'G', 'T'].map(p => p + suffix)).trim();
  const fixed = x => decimals != null ? x.toFixed(decimals) : String(+x.toPrecision(3));
  switch (unit) {
    case 'percent': return fixed(v) + '%';
    case 'percentunit': return fixed(v * 100) + '%';
    case 'bytes': return scaled(v, 1024, ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']);
    case 'decbytes': return si('B');
    case 'bps': return si('b/s');
    case 'Bps': return si('B/s');
    case 'decbits': return si('b');
    case 'hertz': return si('Hz');
    case 's':
      if (v && Math.abs(v) < 1) return scaled(v * 1e6, 1000, ['µs', 'ms']);
      if (Math.abs(v) < 120) return fixed(v) + ' s';
      return Math.abs(v) < 7200 ? fixed(v / 60) + ' min' : Math.abs(v) < 172800 ? fixed(v / 3600) + ' h' : fixed(v / 86400) + ' d';
    case 'bool': return v ? 'True' : 'False';
    case 'bool_yes_no': return v ? 'Yes' : 'No';
    case 'celsius': return fixed(v) + ' °C';
    case 'iops': return si('io/s'); case 'ops': return si('ops/s'); case 'pps': return si('p/s'); case 'eps': return si('e/s');
    case 'short': return si('');
    case 'reqps': return si('req/s');
    case 'binbps': return scaled(v, 1024, ['b/s', 'Kib/s', 'Mib/s', 'Gib/s']);
    case 'rotrpm': return fixed(v) + ' rpm';
    case 'clocks': { const s = Math.floor(v / 1000); return `${Math.floor(s / 86400)}d ${new Date((s % 86400) * 1000).toISOString().slice(11, 19)}`; }
    default: return Number.isInteger(v) ? String(v) : fixed(v);
  }
}
function mapped(v, d) {
  for (const m of d.mappings || []) {
    if (m.type === 'value' && m.options[String(v)]) return m.options[String(v)].text;
    if (m.type === 1 && String(v) === m.value) return m.text;
    if (m.type === 'special' && (v == null || Number.isNaN(v))) return m.options.result?.text;
  }
  return v == null || Number.isNaN(v) ? d.noValue ?? 'N/A' : format(v, d.unit, d.decimals);
}
function threshold(v, d) {
  const t = d.thresholds, max = d.max ?? 100, min = d.min ?? 0;
  let c = 'green';
  for (const s of t?.steps || []) {
    const limit = s.value == null ? -Infinity : t.mode === 'percentage' ? min + (max - min) * s.value / 100 : s.value;
    if (v >= limit) c = s.color;
  }
  return color(d.color?.mode === 'fixed' ? d.color.fixedColor : c, c);
}

/* ---- data ---- */
function legendName(format, metric) {
  if (format && format !== '__auto') return interpolate(format).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => metric[k] ?? '');
  const { __name__: n = '', ...rest } = metric;
  const inner = Object.entries(rest).map(([k, v]) => `${k}="${v}"`).join(', ');
  return inner ? `${n}{${inner}}` : n || 'value';
}
function overrides(panel, name, ref) {
  const out = {};
  for (const o of panel.fieldConfig?.overrides || []) {
    const { id, options } = o.matcher;
    let hit = id === 'byName' && options === name || id === 'byFrameRefID' && options === ref;
    if (id === 'byNames') hit = options.mode === 'exclude' ? !options.names.includes(name) : options.names.includes(name);
    if (id === 'byRegexp') { const m = /^\/(.*)\/(\w*)$/.exec(options); hit = (m ? new RegExp(m[1], m[2]) : new RegExp(`^(?:${options})$`)).test(name); }
    if (hit) for (const p of o.properties) out[p.id] = p.value;
  }
  return out;
}
async function series(panel, width, forceRange) {
  const end = Math.floor(Date.now() / 1000), start = end - rangeSecs();
  const step = Math.max(SCRAPE, Math.ceil(rangeSecs() / Math.max(50, width / 4)));
  const results = await Promise.all((panel.targets || []).filter(t => t.expr && !t.hide).map(async t => {
    const instant = !forceRange && (t.instant || t.format === 'table');
    const query = interpolate(t.expr, step);
    const data = instant ? await api('/api/v1/query', { query, time: end })
      : await api('/api/v1/query_range', { query, start: Math.floor(start / step) * step, end, step });
    const rows = data.resultType === 'scalar' ? [{ metric: {}, values: [data.result] }] : data.result;
    return rows.map(r => ({
      name: legendName(t.legendFormat, r.metric), ref: t.refId, metric: r.metric,
      points: (r.values || [r.value]).map(([ts, v]) => [ts, Number.isFinite(+v) ? +v : null]),
    }));
  }));
  return Object.assign(results.flat(), { end });
}
const calc = (points, kind) => {
  const v = points.map(p => p[1]).filter(x => x != null);
  if (!v.length) return null;
  if (kind === 'max') return Math.max(...v);
  if (kind === 'sum') return v.reduce((a, b) => a + b, 0);
  if (kind === 'first') return v[0];
  if (kind === 'min') return Math.min(...v);
  if (kind === 'mean') return v.reduce((a, b) => a + b, 0) / v.length;
  return v[v.length - 1];
};

/* ---- panels ---- */
function timeseries(panel, box, list) {
  const d = panel.fieldConfig?.defaults || {};
  const times = [...new Set(list.flatMap(s => s.points.map(p => p[0])))].sort((a, b) => a - b);
  list.forEach((s, i) => {
    const o = overrides(panel, s.name, s.ref), custom = { ...d.custom };
    for (const k in o) if (k.startsWith('custom.')) custom[k.slice(7)] = o[k];
    const at = new Map(s.points);
    s.raw = times.map(t => at.get(t) ?? null);
    s.color = color(o.color?.fixedColor, PALETTE[i % PALETTE.length]);
    s.label = o.displayName || s.name;
    s.sign = custom.transform === 'negative-Y' ? -1 : 1;
    s.stack = custom.stacking?.mode && custom.stacking.mode !== 'none' ? `${custom.stacking.mode}:${custom.stacking.group}:${s.sign}` : null;
    s.fill = custom.fillOpacity || 0;
    s.dash = custom.lineStyle?.fill === 'dash' ? [6, 6] : undefined;
    s.hidden = !!custom.hideFrom?.viz;
  });
  const chart = el('div', 'chart'), legend = el('div', panel.options?.legend?.displayMode === 'table' ? 'legend' : 'legend inline');
  box.append(chart, legend);
  const show = panel.options?.legend?.showLegend !== false, calcs = panel.options?.legend?.calcs || [];
  let plot;
  const draw = () => {
    plot?.destroy(); legend.replaceChildren();
    const totals = {}, sums = {};
    list.forEach(s => { if (!s.hidden && s.stack) s.raw.forEach((v, i) => { const k = s.stack; (totals[k] ||= [])[i] = (totals[k][i] || 0) + (v || 0); }); });
    const data = list.map(s => s.raw.map((v, i) => {
      if (v == null) return null;
      if (!s.stack || s.hidden) return v * s.sign;
      const k = s.stack, sum = (sums[k] ||= [])[i] = (sums[k][i] || 0) + v;
      return (k.startsWith('percent') ? sum / (totals[k][i] || 1) * (d.unit === 'percentunit' ? 1 : 100) : sum) * s.sign;
    }));
    // stacked areas: draw the tallest first so lower layers stay visible
    const order = list.map((_, i) => i).sort((a, b) => list[a].stack && list[b].stack ? b - a : 0);
    if (show) {
      const table = el('table'), head = el('tr');
      ['Name', ...calcs.map(c => c === 'lastNotNull' ? 'Last' : c[0].toUpperCase() + c.slice(1))].forEach(h => head.append(el('th', '', h)));
      table.append(head);
      list.forEach(s => {
        const row = el('tr', s.hidden ? 'off' : ''), name = el('td'), key = el('i', 'key');
        key.style.background = s.color; name.append(key, s.label); row.append(name);
        calcs.forEach(c => row.append(el('td', '', format(calc(s.points, c), d.unit, d.decimals))));
        row.onclick = () => { s.hidden = !s.hidden; draw(); };
        table.append(row);
      });
      legend.append(table);
    }
    const axis = { stroke: '#9a9aab', grid: { stroke: '#2a2c33', width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    plot = new uPlot({
      width: chart.clientWidth || 300, height: Math.max(40, chart.clientHeight), legend: { show: false },
      cursor: { drag: { x: false, y: false } },
      scales: { x: { range: () => { const end = list.end; return [end - rangeSecs(), end]; } }, y: { range: (u, lo, hi) => { lo = d.min != null && lo >= 0 ? d.min : Math.min(lo ?? 0, 0); hi = d.max != null ? d.max : (hi ?? 1) * 1.05; return [lo, hi > lo ? hi : lo + 1]; } } },
      axes: [{ ...axis, values: (u, ticks) => ticks.map(t => new Date(t * 1000).toLocaleTimeString('en-GB', rangeSecs() > 900 ? { hour: '2-digit', minute: '2-digit' } : undefined)), space: 70 }, { ...axis, size: 70, values: (u, ticks) => ticks.map(v => format(v, d.unit)) }],
      series: [{}, ...order.map(i => ({ stroke: list[i].color, width: 1, dash: list[i].dash, show: !list[i].hidden, points: { show: false }, fill: list[i].fill ? list[i].color + Math.round(Math.min(list[i].fill, 100) * 2.55).toString(16).padStart(2, '0') : undefined, fillTo: 0 }))],
      hooks: { setCursor: [u => {
        const i = u.cursor.idx, tip = $('tip');
        if (i == null || u.cursor.left < 0) { tip.hidden = true; return; }
        tip.replaceChildren(el('div', '', new Date(times[i] * 1000).toLocaleTimeString()));
        list.filter(s => !s.hidden && s.raw[i] != null).slice(0, 15).forEach(s => {
          const line = el('div'), key = el('i', 'key'); key.style.background = s.color;
          line.append(key, `${s.label}: ${format(s.raw[i], d.unit, d.decimals)}`); tip.append(line);
        });
        const r = u.over.getBoundingClientRect(), x = r.left + u.cursor.left;
        tip.hidden = false;
        tip.style.left = (x + 440 > innerWidth ? Math.max(0, x - tip.offsetWidth - 12) : x + 12) + 'px';
        tip.style.top = Math.min(r.top + u.cursor.top + 12, innerHeight - tip.offsetHeight - 4) + 'px';
      }] },
    }, [times, ...order.map(i => data[i])], chart);
    live.push(plot);
  };
  draw();
}

function single(panel, box, list) {
  const d = panel.fieldConfig?.defaults || {}, reduce = panel.options?.reduceOptions?.calcs?.[0] || 'lastNotNull';
  const tiles = el('div', 'tiles'); box.append(tiles);
  if (panel.type === 'bargauge') tiles.style.flexDirection = 'column';
  (list.length ? list : [{ name: '', points: [] }]).forEach(s => {
    const v = calc(s.points, reduce), c = v == null ? '#8e8ea0' : threshold(v, d), text = mapped(v, d);
    const min = d.min ?? 0, max = d.max ?? (d.unit === 'percentunit' ? 1 : 100), ratio = Math.min(1, Math.max(0, (v - min) / (max - min) || 0));
    if (panel.type === 'bargauge') {
      const row = el('div', 'bar'), track = el('span'), fill = el('i');
      fill.style.cssText = `width:${ratio * 100}%;background:${c}`; track.append(fill);
      row.append(el('div', '', s.name), track, el('div', '', text)); tiles.append(row); return;
    }
    const tile = el('div', 'tile'); tile.style.color = c; tiles.append(tile);
    if (panel.type === 'gauge') {
      const g = svg('svg', { viewBox: '0 0 100 62', class: 'arc' }), arc = { d: 'M10 55A40 40 0 0 1 90 55', fill: 'none', 'stroke-width': 9, pathLength: 100 };
      const label = svg('text', { x: 50, y: 53, 'text-anchor': 'middle', fill: c, 'font-size': 13 }); label.textContent = text;
      g.append(svg('path', { ...arc, stroke: '#2c2f36' }), svg('path', { ...arc, stroke: c, 'stroke-dasharray': `${ratio * 100} 100` }), label);
      tile.append(g); return;
    }
    const named = panel.options?.textMode === 'value_and_name';
    if (named || list.length > 1) tile.append(el('small', '', named && d.displayName || s.name));
    tile.append(el('div', '', panel.options?.textMode === 'name' ? s.name : text));
    const pts = s.points.filter(p => p[1] != null);
    if (panel.options?.graphMode !== 'none' && pts.length > 1) {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), x0 = xs[0], w = xs[xs.length - 1] - x0, lo = Math.min(...ys), h = Math.max(...ys) - lo || 1;
      const g = svg('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none', class: 'spark' });
      g.append(svg('path', { fill: c, d: 'M0 30' + pts.map(p => `L${(p[0] - x0) / w * 100} ${28 - (p[1] - lo) / h * 26}`).join('') + 'L100 30Z' }));
      tile.append(g);
    }
  });
}

function renameByRegex(panel, name) {
  for (const t of panel.transformations || []) if (t.id === 'renameByRegex') name = name.replace(new RegExp(t.options.regex), t.options.renamePattern);
  return name;
}
function filterNames(panel, list) {
  const names = (panel.transformations || []).find(t => t.id === 'filterFieldsByName')?.options?.include?.names;
  return names ? list.filter(s => names.includes(s.name)) : list;
}
const columnsOf = rows => [...new Set(rows.flatMap(Object.keys))];
const title = s => s[0].toUpperCase() + s.slice(1);

/* Apply the panel's transformations to one frame (array of rows) per query. */
function transform(panel, list) {
  const byRef = new Map();
  for (const s of list) {
    if (!byRef.has(s.ref)) byRef.set(s.ref, []);
    const { __name__, ...labels } = s.metric;
    byRef.get(s.ref).push({ ...labels, Value: calc(s.points, 'lastNotNull') });
  }
  let frames = [...byRef].map(([ref, rows]) => ({ ref, rows }));
  const valueName = f => frames.length > 1 ? `Value #${f.ref}` : 'Value';
  const flat = () => frames.flatMap(f => f.rows);
  const join = (keys, suffix) => {
    const out = new Map(), seen = {};
    frames.forEach(f => columnsOf(f.rows).forEach(c => seen[c] = (seen[c] || 0) + 1));
    frames.forEach((f, i) => f.rows.forEach(r => {
      const key = JSON.stringify(keys.map(k => r[k]));
      const row = out.get(key) || {};
      for (const [c, v] of Object.entries(r)) {
        const name = c === 'Value' ? valueName(f) : suffix && !keys.includes(c) && seen[c] > 1 ? `${c} ${i + 1}` : c;
        row[name] ??= v;
      }
      out.set(key, row);
    }));
    frames = [{ ref: '', rows: [...out.values()] }];
  };
  for (const t of panel.transformations || []) {
    const o = t.options || {};
    if (t.id === 'merge' && frames.length > 1) {
      const sets = frames.map(f => columnsOf(f.rows).filter(c => c !== 'Value'));
      join(sets[0].filter(c => sets.every(x => x.includes(c))), false);
    } else if ((t.id === 'seriesToColumns' || t.id === 'joinByField') && frames.length > 1) {
      join([o.byField || 'Time'], true);
    } else if (t.id === 'organize') {
      const rows = flat().map(r => Object.fromEntries(Object.entries(r)
        .filter(([c]) => !o.excludeByName?.[c])
        .sort((a, b) => (o.indexByName?.[a[0]] ?? 99) - (o.indexByName?.[b[0]] ?? 99))
        .map(([c, v]) => [o.renameByName?.[c] || c, v])));
      frames = [{ ref: '', rows }];
    } else if (t.id === 'filterFieldsByName' && o.include?.names) {
      const rows = flat().map(r => Object.fromEntries(o.include.names.filter(c => c in r).map(c => [c, r[c]])));
      frames = [{ ref: '', rows }];
    } else if (t.id === 'reduce') {
      const reducers = o.reducers || ['lastNotNull'];
      frames = [{ ref: '', rows: list.map(s => Object.fromEntries([['Field', s.name], ...reducers.map(k => [title(k.replace('lastNotNull', 'last')), calc(s.points, k)])])) }];
    }
  }
  return flat();
}

function table(panel, box, list) {
  const rows = transform(panel, list), d = panel.fieldConfig?.defaults || {};
  const columns = columnsOf(rows).map(name => ({ name, o: overrides(panel, name) })).filter(c => !c.o['custom.hidden'] && c.name !== 'Time');
  const t = el('table', 'data'), head = el('tr');
  columns.forEach(c => head.append(el('th', '', c.o.displayName || c.name)));
  t.append(head);
  rows.forEach(r => {
    const tr = el('tr');
    columns.forEach(({ name, o }) => {
      const v = r[name], field = { ...d, ...o }, mode = o['custom.cellOptions']?.type || o['custom.displayMode'] || d.custom?.cellOptions?.type;
      const number = typeof v === 'number' || (o.mappings && v != null && v !== '' && !isNaN(v));
      const td = el('td', '', number ? mapped(+v, field) : v ?? '');
      if (number && mode && mode !== 'auto') {
        const c = threshold(+v, field);
        if (mode === 'color-background') { td.style.background = c; td.style.color = '#111217'; } else td.style.color = c;
      }
      tr.append(td);
    });
    t.append(tr);
  });
  const scroll = el('div', 'scroll'); scroll.append(t); box.append(scroll);
}

function piechart(panel, box, list) {
  const d = panel.fieldConfig?.defaults || {}, kind = panel.options?.reduceOptions?.calcs?.[0] || 'lastNotNull';
  const slices = filterNames(panel, list).map((s, i) => ({ name: s.name, v: calc(s.points, kind) || 0, color: color(overrides(panel, s.name, s.ref).color?.fixedColor, PALETTE[i % PALETTE.length]) }));
  const total = slices.reduce((a, s) => a + Math.max(0, s.v), 0);
  if (!total) { box.append(el('div', 'msg', 'No data')); return; }
  const wrap = el('div', 'pie'), g = svg('svg', { viewBox: '-1.05 -1.05 2.1 2.1' }), legend = el('table');
  let angle = -Math.PI / 2;
  slices.forEach(s => {
    const share = Math.max(0, s.v) / total, next = angle + share * 2 * Math.PI * 0.9999;
    const at = a => `${Math.cos(a)} ${Math.sin(a)}`;
    const path = svg('path', { fill: s.color, d: `M0 0L${at(angle)}A1 1 0 ${share > 0.5 ? 1 : 0} 1 ${at(next)}Z` });
    path.append(svg('title', {})); path.firstChild.textContent = s.name;
    g.append(path); angle += share * 2 * Math.PI;
    const row = el('tr'), name = el('td'), key = el('i', 'key'); key.style.background = s.color; name.append(key, s.name);
    row.append(name, el('td', '', format(s.v, d.unit, d.decimals)), el('td', '', (share * 100).toFixed(1) + '%'));
    legend.append(row);
  });
  const side = el('div', 'scroll'); side.append(legend);
  wrap.append(g, side); box.append(wrap);
}

function heatmap(panel, box, list) {
  const times = [...new Set(list.flatMap(s => s.points.map(p => p[0])))].sort((a, b) => a - b);
  const unit = panel.options?.yAxis?.unit || panel.fieldConfig?.defaults?.unit;
  let labels, cells;
  if (list.every(s => s.metric.le !== undefined)) {
    // pre-bucketed, cumulative le series
    const sorted = [...list].sort((a, b) => parseFloat(a.metric.le.replace('+Inf', 'Infinity')) - parseFloat(b.metric.le.replace('+Inf', 'Infinity')));
    const maps = sorted.map(s => new Map(s.points));
    labels = sorted.map(s => s.metric.le);
    cells = times.map(t => maps.map((m, i) => Math.max(0, (m.get(t) || 0) - (i ? maps[i - 1].get(t) || 0 : 0))));
  } else {
    // "calculate" mode: bucket raw values into equal-height bins
    const all = list.flatMap(s => s.points.map(p => p[1])).filter(v => v != null);
    const lo = Math.min(...all), size = (Math.max(...all) - lo) / 12 || 1;
    labels = Array.from({ length: 12 }, (_, i) => format(lo + size * (i + 1), unit));
    const maps = list.map(s => new Map(s.points));
    cells = times.map(t => { const column = Array(12).fill(0); maps.forEach(m => { const v = m.get(t); if (v != null) column[Math.min(11, Math.floor((v - lo) / size))]++; }); return column; });
  }
  const canvas = el('canvas', 'chart'); box.append(canvas);
  const W = canvas.width = canvas.clientWidth || 300, H = canvas.height = canvas.clientHeight || 150;
  const c = canvas.getContext('2d'), left = 60, h = (H - 16) / labels.length, w = (W - left) / Math.max(1, times.length);
  const max = Math.max(1e-12, ...cells.flat());
  cells.forEach((column, x) => column.forEach((v, y) => { if (v > 0) { c.fillStyle = `rgba(255,152,48,${0.15 + 0.85 * Math.sqrt(v / max)})`; c.fillRect(left + x * w, H - 16 - (y + 1) * h, w - 1, h - 1); } }));
  c.fillStyle = '#9a9aab'; c.font = '10px system-ui';
  labels.forEach((l, i) => { if (labels.length < 14 || i % 2 === 0) c.fillText(l, 2, H - 16 - i * h - h / 2 + 3); });
  const clock = t => new Date(t * 1000).toLocaleTimeString('en-GB');
  if (times.length) { c.fillText(clock(times[0]), left, H - 3); c.fillText(clock(times[times.length - 1]), W - 48, H - 3); }
}

async function fill(panel, node) {
  const mine = generation;
  try {
    const single_ = ['stat', 'gauge', 'bargauge'].includes(panel.type);
    let list = await series(panel, node.clientWidth, panel.type === 'stat');
    if (panel.type !== 'table') list = Object.assign(list.map(s => ({ ...s, name: renameByRegex(panel, s.name) })), { end: list.end });
    if (mine !== generation || !node.isConnected) return;
    const box = el('div', 'body');
    node.querySelector('.body').replaceWith(box);
    if (panel.type === 'table') table(panel, box, list);
    else if (single_) single(panel, box, list);
    else if (panel.type === 'piechart') piechart(panel, box, list);
    else if (panel.type === 'heatmap') heatmap(panel, box, list);
    else if (panel.type !== 'timeseries') box.append(el('div', 'msg', `Unsupported panel type: ${panel.type}`));
    else if (!list.length) box.append(el('div', 'msg', 'No data'));
    else timeseries(panel, box, list);
  } catch (e) {
    if (mine === generation) node.querySelector('.body').replaceChildren(el('div', 'msg err', e.message));
  }
}

/* ---- layout ---- */
function sections() {
  const out = [{ row: null, panels: [] }];
  for (const p of dash.panels) {
    if (p.type === 'row') out.push({ row: p, panels: [...(p.panels || [])] });
    else out[out.length - 1].panels.push(p);
  }
  return out.filter(s => s.row || s.panels.length);
}
function render() {
  generation++; live.forEach(p => p.destroy()); live = []; $('tip').hidden = true;
  const y = window.scrollY, main = $('main'), jobs = [];
  main.style.minHeight = main.offsetHeight + 'px';
  main.replaceChildren();
  sections().forEach((s, i) => {
    if (s.row) {
      const h = el('h2', '', (open.has(i) ? '▾ ' : '▸ ') + interpolate(s.row.title, SCRAPE, true));
      h.onclick = () => { open.has(i) ? open.delete(i) : open.add(i); render(); };
      main.append(h);
      if (!open.has(i)) return;
    }
    const grid = el("div", "grid"), top = Math.min(...s.panels.map(p => p.gridPos?.y ?? 0));
    for (const p of s.panels) {
      const { x = 0, y: py = 0, w = 6, h = 3 } = p.gridPos || {}, node = el('section', 'panel');
      node.style.gridColumn = `${x + 1} / span ${w}`; node.style.gridRow = `${py - top + 1} / span ${h}`;
      node.append(el('h3', '', interpolate(p.title || '', SCRAPE, true)), el('div', 'body'));
      node.title = p.description || '';
      grid.append(node); jobs.push([p, node]);
    }
    main.append(grid);
  });
  window.scrollTo(0, y); main.style.minHeight = '';
  jobs.forEach(([p, n]) => fill(p, n));
}

async function load(name) {
  dash = await api('/ui/dashboards/' + encodeURIComponent(name));
  vars = {};
  open = new Set(sections().flatMap((s, i) => !s.row || !s.row.collapsed ? [i] : []));
  await loadVars(); render();
}
function schedule() {
  clearInterval(timer);
  if (+$('every').value) timer = setInterval(() => { if (!document.hidden && $('tip').hidden) render(); }, $('every').value * 1000);
}
(async () => {
  const list = await api('/ui/dashboards'), url = new URLSearchParams(location.search);
  list.forEach(d => $('dash').add(new Option(d.title, d.name)));
  if (!list.length) { $('main').textContent = 'No dashboards found. Check dashboards_dir.'; return; }
  if (list.some(d => d.name === url.get('d'))) $('dash').value = url.get('d');
  if (url.get('range')) $('range').value = url.get('range');
  $('dash').onchange = () => { history.replaceState(null, '', '?d=' + encodeURIComponent($('dash').value)); load($('dash').value); };
  $('range').onchange = $('reload').onclick = () => render();
  $('every').onchange = schedule;
  let resize; addEventListener('resize', () => { clearTimeout(resize); resize = setTimeout(render, 300); });
  await load($('dash').value); schedule();
})();
