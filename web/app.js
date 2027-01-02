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
  const r = await fetch(path.replace(/^\//, '') + (params ? '?' + new URLSearchParams(params) : ''));
  const j = await r.json();
  if (j.status === 'error') throw new Error(j.error);
  return j.data !== undefined ? j.data : j;
}

/* ---- variables ---- */
const rangeSecs = () => +$('range').value;
const regexEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const regexFrom = pat => { const m = /^\/(.*)\/([a-z]*)$/s.exec(pat || ''); return m ? new RegExp(m[1], m[2]) : new RegExp(pat); };
function varText(v, format, step) {
  const auto = x => x === '$__auto_interval' ? step + 's'
    : x === '$__auto_interval_interval' ? Math.max(step + SCRAPE, 4 * SCRAPE) + 's' : x;
  if (v.all) return v.def.allValue || '.*';
  const sel = v.selected.map(auto);
  if (format === 'csv') return sel.join(',');
  if (format === 'pipe' || format === 'regex' || v.def.multi)
    return sel.map(x => regexEsc(x).replace(/\\/g, '\\\\')).join('|');
  return sel[0] ?? '';
}
function interpolate(q, step = SCRAPE, overrides, raw) {
  const now = Math.floor(Date.now() / 1000);
  const builtins = { __rate_interval: Math.max(step + SCRAPE, 4 * SCRAPE) + 's', __interval: step + 's',
    __range: rangeSecs() + 's', __range_s: rangeSecs(), __auto_interval: step + 's',
    __auto_interval_interval: Math.max(step + SCRAPE, 4 * SCRAPE) + 's',
    __from: (now - rangeSecs()) * 1000, __to: now * 1000 };
  return String(q).replace(/\$\{(\w+)(?::(\w+))?\}|\$(\w+)/g, (m, a, format, b) => {
    const name = a || b;
    if (overrides && overrides[name] != null) return overrides[name];
    if (name in builtins) return builtins[name];
    const v = vars[name];
    if (!v) return m;
    if (raw && !format) return v.all ? 'All' : v.selected.join(', ');
    return varText(v, format, step);
  });
}
const splitTop = s => {
  const out = []; let depth = 0, cur = '', quote = '';
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '(') depth++;
    else if (ch === '}' || ch === ')') depth--;
    if (ch === ',' && !depth) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
};
async function variableValues(v) {
  const q = typeof v.query === 'string' ? v.query : v.query?.query || v.definition || '';
  let values = [];
  const labelValues = /^label_values\(([\s\S]*)\)$/.exec(q.trim());
  const queryResult = /^query_result\(([\s\S]*)\)$/.exec(q.trim());
  if (v.type === 'constant') values = [q];
  else if (v.type === 'textbox') values = [q || v.current?.value || ''];
  else if (v.type === 'interval' || v.type === 'custom')
    values = v.options?.length ? v.options.map(o => o.value) : q.split(',').map(x => x.trim()).filter(Boolean);
  else if (labelValues) {
    const args = splitTop(labelValues[1]), label = args[args.length - 1];
    const params = { end: Date.now() / 1000 };
    if (args.length > 1) params['match[]'] = interpolate(args.slice(0, -1).join(','));
    values = await api(`/api/v1/label/${label}/values`, params);
  } else if (queryResult) {
    const data = await api('/api/v1/query', { query: interpolate(queryResult[1]), time: Date.now() / 1000 });
    values = data.resultType === 'vector'
      ? data.result.map(r => `${r.metric.__name__ || ''}{${Object.entries(r.metric).filter(([k]) => k !== '__name__').map(([k, x]) => `${k}="${x}"`).join(',')}} ${r.value[1]} ${r.value[0]}`)
      : [`{} ${data.result[1]} ${data.result[0]}`];
  } else if (/^label_names\(\)$/.test(q.trim())) values = await api('/api/v1/labels');
  else if (/^metrics\(([\s\S]*)\)$/.test(q.trim())) {
    const pat = /^metrics\(([\s\S]*)\)$/.exec(q.trim())[1];
    values = (await api('/api/v1/label/__name__/values')).filter(x => !pat || regexFrom(pat).test(x));
  } else values = (v.options || []).map(o => o.value).filter(x => x != null && x !== '$__all');
  if (v.regex) {
    const re = regexFrom(v.regex);
    values = values.map(x => { const m = re.exec(x); return m ? (m[1] ?? m[0]) : null; }).filter(x => x != null);
  }
  return [...new Set(values.map(String))];
}
async function loadVars() {
  const box = $('vars'), url = new URLSearchParams(location.search);
  box.replaceChildren();
  const previous = vars; vars = {};
  // dependency order: a variable whose query references another loads after it
  const defs = [...(dash.templating?.list || [])];
  const refs = v => [...JSON.stringify(v.query || '').matchAll(/\$(\w+)/g)].map(m => m[1]);
  defs.sort((a, b) => 0);
  for (let i = 0; i < defs.length; i++)
    for (let j = i + 1; j < defs.length; j++)
      if (refs(defs[i]).includes(defs[j].name)) { defs.splice(i, 0, defs.splice(j, 1)[0]); i = -1; break; }
  for (const v of defs) {
    if (v.type === 'datasource' || v.type === 'adhoc') continue;
    let values = [];
    try { values = await variableValues(v); } catch { values = []; }
    const cur = v.current?.value;
    const wanted = previous[v.name] ? (previous[v.name].all ? ['$__all'] : previous[v.name].selected)
      : url.getAll('var-' + v.name).length ? url.getAll('var-' + v.name)
      : (Array.isArray(cur) ? cur : cur != null && cur !== '' ? [cur] : []).map(String);
    const all = wanted.includes('$__all') || (!wanted.length && v.includeAll && v.multi);
    let selected = wanted.filter(x => values.includes(x));
    if (!selected.length) selected = v.multi ? [...values] : values.slice(0, 1);
    vars[v.name] = { def: v, values, selected, all: !!all, value: all ? '$__all' : selected[0] ?? '' };
    if (v.hide === 2 || v.type === 'constant') continue;
    const label = el('label', '', (v.label || v.name) + ' ');
    const changed = async () => { await loadVars(); render(); };
    if (v.type === 'textbox') {
      const input = el('input'); input.value = selected[0] || '';
      input.onchange = () => { vars[v.name].selected = [input.value]; changed(); };
      label.append(input);
    } else if (v.multi) {
      const details = el('details', 'multi'), summary = el('summary', '', all ? 'All' : selected.join(', ') || '(none)');
      details.append(summary);
      const menu = el('div', 'multi-menu');
      const mk = (text, checked, fn) => {
        const row = el('label'), cb = el('input'); cb.type = 'checkbox'; cb.checked = checked;
        cb.onchange = () => fn(cb.checked); row.append(cb, text); menu.append(row);
      };
      if (v.includeAll) mk('All', all, on => { vars[v.name].all = on; changed(); });
      values.forEach(x => mk(x, !all && selected.includes(x), on => {
        vars[v.name].all = false;
        vars[v.name].selected = on ? [...new Set([...vars[v.name].selected, x])]
          : vars[v.name].selected.filter(y => y !== x);
        changed();
      }));
      details.append(menu); label.append(details);
    } else {
      const select = el('select');
      if (v.includeAll) select.add(new Option('All', '$__all'));
      values.forEach(x => select.add(new Option(x, x)));
      select.value = all ? '$__all' : selected[0] ?? '';
      select.onchange = () => {
        vars[v.name].all = select.value === '$__all';
        vars[v.name].selected = select.value === '$__all' ? [...values] : [select.value];
        changed();
      };
      label.append(select);
    }
    box.append(label);
  }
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
    default: return Number.isInteger(v) ? String(v) : fixed(v);
  }
}
function mapped(v, d) {
  for (const m of d.mappings || []) {
    if (m.type === 'value' && m.options[String(v)]) return m.options[String(v)].text;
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
  if (format && format !== '__auto') return interpolate(format, SCRAPE, null, true).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => metric[k] ?? '');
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
async function series(panel, width, forceRange, override) {
  const end = Math.floor(Date.now() / 1000), start = end - rangeSecs();
  const step = Math.max(SCRAPE, Math.ceil(rangeSecs() / Math.max(50, width / 4)));
  const allPanels = [];
  (function walk(ps) { for (const x of ps || []) { allPanels.push(x); walk(x.panels); } })(dash.panels);
  const targets = (panel.targets || []).flatMap(t => t.panelId != null
    ? (allPanels.find(x => x.id === t.panelId)?.targets || []) : [t]);
  const results = await Promise.all(targets.filter(t => t.expr && !t.hide).map(async t => {
    const instant = !forceRange && (t.instant || t.format === 'table');
    const query = interpolate(t.expr, step, override);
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
    s.raw = times.map(t => at.get(t) ?? (panel._nullAsZero ? 0 : null));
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
    const tile = el('div', 'tile'); tiles.append(tile);
    if (panel.options?.colorMode === 'background' && c !== 'transparent') {
      tile.style.background = c; tile.style.color = '#111217';
    } else tile.style.color = c === 'transparent' ? '#ccccdc' : c;
    if (panel.type === 'gauge') {
      const g = svg('svg', { viewBox: '0 0 100 62', class: 'arc' }), arc = { d: 'M10 55A40 40 0 0 1 90 55', fill: 'none', 'stroke-width': 9, pathLength: 100 };
      const label = svg('text', { x: 50, y: 53, 'text-anchor': 'middle', fill: c, 'font-size': 13 }); label.textContent = text;
      g.append(svg('path', { ...arc, stroke: '#2c2f36' }), svg('path', { ...arc, stroke: c, 'stroke-dasharray': `${ratio * 100} 100` }), label);
      tile.append(g); return;
    }
    const named = panel.options?.textMode === 'value_and_name';
    if (named || list.length > 1) tile.append(el('small', '', named && d.displayName || s.name));
    tile.append(el('div', '', (panel._prefix || '') + text + (panel._postfix || '')));
    const pts = s.points.filter(p => p[1] != null);
    if (panel.options?.graphMode !== 'none' && pts.length > 1) {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), x0 = xs[0], w = xs[xs.length - 1] - x0, lo = Math.min(...ys), h = Math.max(...ys) - lo || 1;
      const g = svg('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none', class: 'spark' });
      g.append(svg('path', { fill: c, d: 'M0 30' + pts.map(p => `L${(p[0] - x0) / w * 100} ${28 - (p[1] - lo) / h * 26}`).join('') + 'L100 30Z' }));
      tile.append(g);
    }
  });
}

function table(panel, box, list) {
  const d = panel.fieldConfig?.defaults || {};
  // legacy multi-target pivot: one "Value #<refId>" column per target
  const refIds = [...new Set(list.map(s => s.ref))];
  if (refIds.length > 1 && (panel._styles || []).some(st => /^Value #/.test(st.pattern || ''))) {
    const styles = panel._styles, styleFor = c => styles.find(st => st.pattern === c);
    const labelCols = [...new Set(list.flatMap(s => Object.keys(s.metric).filter(k => k !== '__name__' && styleFor(k))))];
    const cols = [...labelCols, ...refIds.map(r => `Value #${r}`).filter(c => styleFor(c))]
      .sort((a, b) => styles.indexOf(styleFor(a)) - styles.indexOf(styleFor(b)));
    const rows = new Map();
    for (const s of list) {
      const key = s.metric.instance || JSON.stringify(s.metric);
      if (!rows.has(key)) rows.set(key, { labels: {}, values: {} });
      Object.assign(rows.get(key).labels, s.metric);
      rows.get(key).values[`Value #${s.ref}`] = calc(s.points, 'lastNotNull');
    }
    const t = el('table', 'data'), head = el('tr');
    cols.forEach(c => head.append(el('th', '', styleFor(c)?.alias || c)));
    t.append(head);
    rows.forEach(r => {
      const tr = el('tr');
      cols.forEach(c => tr.append(el('td', '', c.startsWith('Value #')
        ? format(r.values[c], legacyUnit(styleFor(c)?.unit), styleFor(c)?.decimals) : r.labels[c] ?? '')));
      t.append(tr);
    });
    const scroll = el('div', 'scroll'); scroll.append(t); box.append(scroll);
    return;
  }
  let rows = list.map(s => ({ ...s.metric, Value: calc(s.points, 'lastNotNull'), _series: s }));
  let columns = [...new Set(rows.flatMap(r => Object.keys(r).filter(k => k !== '_series')))]
    .filter(c => c !== '__name__');
  const rename = {};
  for (const tf of panel.transformations || []) {
    const o = tf.options || {};
    if (tf.id === 'reduce') {
      const reducers = o.reducers || ['last'];
      rows = list.map(s => Object.fromEntries([['Field', s.name],
        ...reducers.map(r => [r, calc(s.points, r === 'last' ? 'lastNotNull' : r)])]));
      columns = ['Field', ...reducers];
    } else if (tf.id === 'seriesToColumns') {
      const by = o.byField;
      const values = [...new Set(list.map(s => s.metric[by]).filter(Boolean))];
      const grouped = new Map();
      for (const s of list) {
        const labels = { ...s.metric }; delete labels[by]; delete labels.__name__;
        const key = JSON.stringify(labels);
        if (!grouped.has(key)) grouped.set(key, { ...labels });
        grouped.get(key)[s.metric[by]] = calc(s.points, 'lastNotNull');
      }
      rows = [...grouped.values()];
      columns = [...new Set(rows.flatMap(Object.keys))].filter(c => !values.includes(c)).concat(values);
    } else if (tf.id === 'filterFieldsByName') {
      if (o.include?.names?.length) columns = columns.filter(c => o.include.names.includes(c) || o.include.names.includes(rename[c]));
      if (o.exclude?.names?.length) columns = columns.filter(c => !o.exclude.names.includes(c));
    } else if (tf.id === 'renameByRegex' && o.regex) {
      const re = new RegExp(o.regex);
      columns.forEach(c => { if (re.test(c)) rename[c] = c.replace(re, o.renamePattern || '$1'); });
    } else if (tf.id === 'organize') {
      columns = columns.filter(c => !o.excludeByName?.[c])
        .sort((a, b) => (o.indexByName?.[a] ?? 99) - (o.indexByName?.[b] ?? 99));
      Object.assign(rename, o.renameByName || {});
    }
    // merge: rows from all targets are already one list
  }
  const styled = new Set();
  for (const st of panel._styles || []) {
    const match = c => st.pattern && (st.pattern.startsWith('/') ? regexFrom(st.pattern).test(c) : st.pattern === c);
    if (st.type === 'hidden') columns = columns.filter(c => styled.has(c) || !match(c));
    else columns.forEach(c => { if (match(c)) { styled.add(c); if (st.alias && rename[c] == null) rename[c] = st.alias; } });
  }
  columns = columns.filter(c => !overrides(panel, rename[c] || c)['custom.hidden'] && !overrides(panel, c)['custom.hidden']);
  if (columns.includes('Value')) rows.sort((a, b) => (b.Value ?? -Infinity) - (a.Value ?? -Infinity));
  const t = el('table', 'data'), head = el('tr');
  columns.forEach(c => head.append(el('th', '', rename[c] || c)));
  t.append(head);
  rows.forEach(r => {
    const tr = el('tr');
    columns.forEach(c => tr.append(el('td', '', typeof r[c] === 'number' ? format(r[c], d.unit, d.decimals) : r[c] ?? '')));
    t.append(tr);
  });
  const scroll = el('div', 'scroll'); scroll.append(t); box.append(scroll);
}

function textPanel(panel, box) {
  const o = panel.options || {}, content = interpolate(o.content ?? panel.content ?? '', SCRAPE, panel._repeatOverride, true);
  const div = el('div', 'text-panel');
  if ((o.mode || panel.mode) === 'html') div.textContent = content.replace(/<[^>]+>/g, ' ');
  else div.innerHTML = content.replace(/&nbsp;/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/^### (.*)$/gm, '<h4>$1</h4>').replace(/^## (.*)$/gm, '<h3>$1</h3>')
    .replace(/^# (.*)$/gm, '<h2>$1</h2>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/^- (.*)$/gm, '• $1').replace(/\n/g, '<br>');
  box.append(div);
}
function pie(panel, box, list) {
  const d = panel.fieldConfig?.defaults || {};
  const kind = panel.options?.reduceOptions?.calcs?.[0] || 'lastNotNull';
  const vals = list.map(s => ({ name: s.name, v: Math.max(0, calc(s.points, kind === 'last' ? 'lastNotNull' : kind) || 0) }))
    .filter(x => x.v > 0);
  if (!vals.length) { box.append(el('div', 'msg', 'No data')); return; }
  const total = vals.reduce((a, b) => a + b.v, 0);
  const R = 70, r = panel.options?.pieType === 'pie' ? 0 : 42, cx = 80, cy = 80;
  let a0 = -Math.PI / 2;
  const g = svg('svg', { viewBox: '0 0 160 160', class: 'pie' });
  vals.forEach((x, i) => {
    if (x.v / total > 0.999) {
      g.append(r === 0 ? svg('circle', { cx, cy, r: R, fill: PALETTE[i % PALETTE.length] })
        : svg('circle', { cx, cy, r: (R + r) / 2, fill: 'none', stroke: PALETTE[i % PALETTE.length], 'stroke-width': R - r }));
      return;
    }
    const a1 = a0 + x.v / total * Math.PI * 2, large = a1 - a0 > Math.PI ? 1 : 0;
    const P = (a, rad) => `${cx + rad * Math.cos(a)} ${cy + rad * Math.sin(a)}`;
    g.append(svg('path', { fill: PALETTE[i % PALETTE.length], d: r === 0
      ? `M ${cx} ${cy} L ${P(a0, R)} A ${R} ${R} 0 ${large} 1 ${P(a1, R)} Z`
      : `M ${P(a0, R)} A ${R} ${R} 0 ${large} 1 ${P(a1, R)} L ${P(a1, r)} A ${r} ${r} 0 ${large} 0 ${P(a0, r)} Z` }));
    a0 = a1;
  });
  const wrap = el('div', 'pie-wrap'), legend = el('div', 'legend');
  vals.forEach((x, i) => {
    const row = el('div'), key = el('i', 'key'); key.style.background = PALETTE[i % PALETTE.length];
    row.append(key, `${x.name} — ${format(x.v, d.unit, d.decimals)} (${(x.v / total * 100).toFixed(1)}%)`);
    legend.append(row);
  });
  wrap.append(g, legend); box.append(wrap);
}
function heatmap(panel, box, list) {
  const rows = list.map(s => ({ le: parseFloat(s.metric.le ?? s.name), s }))
    .filter(x => !Number.isNaN(x.le)).sort((a, b) => a.le - b.le);
  const useRows = rows.length ? rows : list.map((s, i) => ({ le: i, s }));
  if (!useRows.length || !useRows.some(x => x.s.points.some(p => p[1] != null))) {
    box.append(el('div', 'msg', 'No data')); return;
  }
  const times = [...new Set(useRows.flatMap(x => x.s.points.map(p => p[0])))].sort((a, b) => a - b);
  // Prometheus buckets are cumulative in le; heatmap cells are per-bucket counts
  const cell = (ri, t) => {
    const v = new Map(useRows[ri].s.points).get(t);
    if (v == null) return null;
    if (!rows.length || ri === 0) return v;
    const prev = new Map(useRows[ri - 1].s.points).get(t);
    return prev == null ? v : Math.max(0, v - prev);
  };
  const max = Math.max(...useRows.flatMap((x, ri) => times.map(t => cell(ri, t) || 0)), 0) || 1;
  const unit = panel.options?.yAxis?.unit || panel.yAxis?.format || panel.fieldConfig?.defaults?.unit;
  const wrap = el('div', 'heatmap');
  const yAxis = el('div', 'heatmap-y');
  [...useRows].reverse().forEach(x => yAxis.append(el('div', '', Number.isFinite(x.le) ? format(x.le, unit) : '+Inf')));
  const canvas = el('canvas'); canvas.width = Math.max(50, times.length * 4); canvas.height = useRows.length * 14;
  const ctx = canvas.getContext('2d'), cw = canvas.width / times.length, ch = canvas.height / useRows.length;
  useRows.forEach((x, ri) => {
    const y = (useRows.length - 1 - ri) * ch;
    times.forEach((t, ci) => {
      const v = cell(ri, t); if (!v) return;
      const f = Math.sqrt(Math.min(1, v / max));
      ctx.fillStyle = `rgba(${Math.round(87 + 168 * f)},${Math.round(148 - 60 * f)},${Math.round(242 - 180 * f)},${0.15 + 0.85 * f})`;
      ctx.fillRect(ci * cw, y, Math.ceil(cw), ch - 1);
    });
  });
  const xAxis = el('div', 'heatmap-x',
    `${new Date(times[0] * 1000).toLocaleTimeString()} — ${new Date(times[times.length - 1] * 1000).toLocaleTimeString()} · max ${format(max)}`);
  const main = el('div', 'heatmap-main'); main.append(canvas, xAxis);
  wrap.append(yAxis, main); box.append(wrap);
}
function statusHistory(panel, box, list) {
  if (!list.length) { box.append(el('div', 'msg', 'No data')); return; }
  const d = panel.fieldConfig?.defaults || {};
  const wrap = el('div', 'status-history');
  list.forEach(s => {
    const row = el('div', 'status-row'), cells = el('div', 'status-cells');
    s.points.forEach(([, v]) => {
      const c = el('i'); c.style.background = v == null ? '#22252b' : threshold(v, d);
      c.title = `${s.name}: ${mapped(v, d)}`; cells.append(c);
    });
    row.append(el('div', 'status-name', s.name), cells); wrap.append(row);
  });
  box.append(wrap);
}

async function fill(panel, node) {
  const mine = generation;
  try {
    if (panel.type === 'text') {
      const box = el('div', 'body'); node.querySelector('.body').replaceWith(box);
      textPanel(panel, box); return;
    }
    const single_ = ['stat', 'gauge', 'bargauge'].includes(panel.type);
    const list = await series(panel, node.clientWidth, panel.type === 'stat', panel._repeatOverride);
    if (mine !== generation || !node.isConnected) return;
    const box = el('div', 'body');
    node.querySelector('.body').replaceWith(box);
    if (panel.type === 'table') table(panel, box, list);
    else if (panel.type === 'piechart') pie(panel, box, list);
    else if (panel.type === 'heatmap') heatmap(panel, box, list);
    else if (panel.type === 'status-history') statusHistory(panel, box, list);
    else if (single_) single(panel, box, list);
    else if (panel.type !== 'timeseries') box.append(el('div', 'msg', `Unsupported panel type: ${panel.type}`));
    else if (!list.length) box.append(el('div', 'msg', 'No data'));
    else timeseries(panel, box, list);
  } catch (e) {
    if (mine === generation) node.querySelector('.body').replaceChildren(el('div', 'msg err', e.message));
  }
}

/* ---- legacy dashboard normalization ---- */
const LEGACY_UNITS = { decbytes: 'bytes', kbytes: 'bytes', mbytes: 'bytes', gbytes: 'bytes', dtms: 'ms', dts: 's', dth: 'h' };
const legacyUnit = u => LEGACY_UNITS[u] || u || 'none';
function legacyThresholds(p) {
  if (Array.isArray(p.thresholds) && p.thresholds.length)
    return { mode: 'absolute', steps: [{ color: 'green' },
      ...p.thresholds.filter(t => t.value != null).map(t => ({ value: t.value, color: t.color }))] };
  if (typeof p.thresholds === 'string' && p.thresholds && p.colors?.length) {
    const vals = p.thresholds.split(',').map(x => parseFloat(x)).filter(x => !Number.isNaN(x));
    return { mode: 'absolute', steps: [{ color: p.colors[0] },
      ...vals.map((v, i) => ({ value: v, color: p.colors[i + 1] || p.colors[p.colors.length - 1] }))] };
  }
}
function normalizePanel(p) {
  if (!p || typeof p !== 'object') return p;
  if (p.panels) p = { ...p, panels: p.panels.map(normalizePanel) };
  const gridPos = p.gridPos || { w: Math.min(24, (p.span || 6) * 2), h: 8, x: 0, y: 0, _auto: true };
  if (p.type === 'graph') {
    const y = (p.yaxes || [])[0] || {}, overrides = [];
    for (const [alias, c] of Object.entries(p.aliasColors || {}))
      overrides.push({ matcher: { id: 'byName', options: alias }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor: c } }] });
    for (const so of p.seriesOverrides || []) {
      const props = [];
      if (so.color) props.push({ id: 'color', value: { mode: 'fixed', fixedColor: so.color } });
      if (so.fill != null) props.push({ id: 'custom.fillOpacity', value: so.fill * 10 });
      if (so.linewidth != null) props.push({ id: 'custom.lineWidth', value: so.linewidth });
      if (so.stack != null) props.push({ id: 'custom.stacking', value: { mode: so.stack ? 'normal' : 'none' } });
      if (so.transform) props.push({ id: 'custom.transform', value: so.transform });
      if (so.dashes) props.push({ id: 'custom.lineStyle', value: { fill: 'dash' } });
      if (so.hiddenSeries || so.lines === false) props.push({ id: 'custom.hideFrom', value: { viz: true } });
      overrides.push({ matcher: (so.alias || '').startsWith('/') ? { id: 'byRegexp', options: so.alias }
        : { id: 'byName', options: so.alias || '' }, properties: props });
    }
    const leg = p.legend || {};
    const calcs = [['min', leg.min], ['max', leg.max], ['mean', leg.avg], ['lastNotNull', leg.current], ['sum', leg.total]]
      .filter(([, on]) => on).map(([c]) => c);
    return { ...p, type: 'timeseries', gridPos,
      fieldConfig: { defaults: { unit: legacyUnit(y.format), decimals: p.decimals ?? y.decimals ?? undefined,
        min: y.min ?? undefined, max: y.max ?? undefined, thresholds: legacyThresholds(p),
        custom: { fillOpacity: (p.fill ?? 1) * 10, lineWidth: p.linewidth ?? 1,
          stacking: { mode: p.percentage ? 'percent' : p.stack ? 'normal' : 'none' },
          spanNulls: p.nullPointMode === 'connected', drawStyle: p.bars ? 'bars' : 'line' } }, overrides },
      options: { legend: { showLegend: leg.show !== false, displayMode: leg.alignAsTable ? 'table' : 'list',
        placement: leg.rightSide ? 'right' : 'bottom', calcs } },
      _nullAsZero: p.nullPointMode === 'null as zero' };
  }
  if (p.type === 'singlestat') {
    const mappings = [];
    for (const vm of p.valueMaps || []) mappings.push({ type: 'value', options: { [vm.value]: { text: vm.text } } });
    for (const rm of p.rangeMaps || [])
      mappings.push(rm.from === 'null' || rm.to === 'null'
        ? { type: 'special', options: { match: 'null', result: { text: rm.text } } }
        : { type: 'range', options: { from: parseFloat(rm.from), to: parseFloat(rm.to), result: { text: rm.text } } });
    if (p.nullText) mappings.push({ type: 'special', options: { match: 'null+nan', result: { text: p.nullText } } });
    const gauge = p.gauge || {};
    return { ...p, type: gauge.show ? 'gauge' : 'stat', gridPos, _prefix: p.prefix || '', _postfix: p.postfix || '',
      fieldConfig: { defaults: { unit: legacyUnit(p.format), decimals: p.decimals ?? undefined,
        min: gauge.minValue ?? undefined, max: gauge.maxValue ?? undefined,
        thresholds: legacyThresholds(p), mappings }, overrides: [] },
      options: { colorMode: p.colorBackground ? 'background' : p.colorValue ? 'value' : 'none',
        graphMode: p.sparkline?.show ? 'area' : 'none', textMode: 'value',
        reduceOptions: { calcs: [{ avg: 'mean', current: 'lastNotNull', total: 'sum', min: 'min', max: 'max' }[p.valueName] || 'lastNotNull'] } } };
  }
  if (p.type === 'table-old' || (p.type === 'table' && p.styles))
    return { ...p, type: 'table', gridPos, _styles: p.styles || [] };
  if (p.type === 'grafana-piechart-panel') return { ...p, type: 'piechart', gridPos };
  return { ...p, gridPos };
}
function normalizeDashboard(d) {
  if (Array.isArray(d.rows) && d.rows.length && !(d.panels || []).length)
    return { ...d, panels: d.rows.map(r => ({ type: 'row', title: r.title, collapsed: !!r.collapse,
      gridPos: { w: 24, h: 1, x: 0, y: 0 },
      panels: (() => { let x = 0, y = 0; const h = Math.max(3, Math.round((parseInt(r.height) || 250) / 30));
        return (r.panels || []).map(p => {
          const w = Math.min(24, (p.span || 6) * 2);
          if (x + w > 24) { x = 0; y += h; }
          const pos = { w, h, x, y }; x += w;
          return normalizePanel({ ...p, gridPos: pos });
        }); })() })) };
  return { ...d, panels: (d.panels || []).map(normalizePanel) };
}
function expandRepeat(p) {
  if (!p.repeat) return [p];
  const name = String(p.repeat).replace(/^\$/, ''), v = vars[name];
  const values = v ? (v.all ? v.values : v.selected) : [];
  if (!values.length) return [p];
  return values.map(value => ({ ...p, repeat: null, _repeatOverride: { [name]: value },
    gridPos: p.repeatDirection === 'v' ? p.gridPos
      : { ...p.gridPos, w: Math.max(3, Math.floor(24 / (p.maxPerRow || 4))) } }));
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
      const h = el('h2', '', (open.has(i) ? '▾ ' : '▸ ') + interpolate(s.row.title, SCRAPE, null, true));
      h.onclick = () => { open.has(i) ? open.delete(i) : open.add(i); render(); };
      main.append(h);
      if (!open.has(i)) return;
    }
    const grid = el('div', 'grid'), top = Math.min(...s.panels.map(p => p.gridPos.y));
    let autoX = 0, autoY = Math.max(0, ...s.panels.map(p => p.gridPos.y + p.gridPos.h));
    for (const p of s.panels.flatMap(expandRepeat)) {
      if (p.gridPos._auto) {
        if (autoX + p.gridPos.w > 24) { autoX = 0; autoY += p.gridPos.h; }
        p.gridPos = { ...p.gridPos, x: autoX, y: autoY }; autoX += p.gridPos.w;
      }
      const { x, y: py, w, h } = p.gridPos, node = el('section', 'panel');
      node.style.gridColumn = `${x + 1} / span ${w}`; node.style.gridRow = `${py - top + 1} / span ${h}`;
      node.append(el('h3', '', interpolate(p.title || '', SCRAPE, p._repeatOverride, true)), el('div', 'body'));
      node.title = p.description || '';
      grid.append(node); jobs.push([p, node]);
    }
    main.append(grid);
  });
  window.scrollTo(0, y); main.style.minHeight = '';
  jobs.forEach(([p, n]) => fill(p, n));
}

async function load(name) {
  dash = normalizeDashboard(await api('/ui/dashboards/' + encodeURIComponent(name)));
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
