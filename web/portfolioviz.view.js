/* =============================================================================================
   portfolioviz.view.js — everything that reads or writes the page.

   Runs after portfolioviz.model.js and reads its state and helpers directly (one shared global
   scope; no modules). The model never calls into here — the arrow points one way.

   Sections, in order:

     formatting           money and percent formatters, and the "Show €" mask
     geometry             SVG element helper, polar points, pie wedge paths
     pie                  renderPie — area-true wedges, one per position
     shared chrome        the tooltip fragments both charts use, and tooltip placement
     tables + headline    the positions/closed/trades tables and the stat tiles
     map                  the sector treemap, its colour ramp, and the realised bar under it
     detail overlay       the per-position price chart in the modal
     views + controls     show(), the segmented control, the From/As-of range pickers, the keys
     startup              MODE sync, load(), and the fetch that starts it all

   AREA IS VALUE everywhere it appears — the pie's radii, the map's tiles, the realised bar's
   widths. When the as-of map shrinks, it shrinks by the square root of the value ratio for the
   same reason. Keep that true of anything new — and note that chrome costs area: any gap, inset
   or label strip you carve out of a tile has to be paid for out of the layout (squarifyNet), not
   out of the tile, or the smallest positions quietly stop being drawn to scale.
   ============================================================================================= */

/* ---------- errors ----------
   The page has one visible error slot, #err, and until now only show()'s own try/catch ever
   reached it. Anything thrown inside an event listener — a tooltip's pointerenter, a button's
   click — went to the console and nowhere else, which makes a broken hover indistinguishable from
   a hover that simply does nothing. Route uncaught errors and rejected promises here as well, one
   line per distinct message so a handler that fires on every mouse move cannot flood it. */
const SEEN_ERRORS = new Set();
function reportError(where, err) {
  const msg = `${where}: ${(err && err.message) || err}`;
  console.error(where, err);
  if (SEEN_ERRORS.has(msg)) return;
  SEEN_ERRORS.add(msg);
  const slot = document.getElementById('runtimeErr');
  if (!slot) return;
  slot.textContent = [...SEEN_ERRORS].join(' · ');
  slot.hidden = false;
}
addEventListener('error', e => reportError('uncaught', e.error || e.message));
addEventListener('unhandledrejection', e => reportError('unhandled rejection', e.reason));

/* ---------- formatting ---------- */
let SHOW_MONEY = true;              // the "Show €" switch; off replaces every amount with xxxx

// Intl.NumberFormat is expensive to construct and these run once per table cell and tooltip
// row — build each shape once per currency and hand the same formatter back every time.
const FMT_SHAPES = {
  money0:  () => ({ style: 'currency', currency: CCY, maximumFractionDigits: 0 }),
  money2:  () => ({ style: 'currency', currency: CCY, minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  plain0:  () => ({ maximumFractionDigits: 0 }),
  plain2:  () => ({ minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  percent: () => ({ style: 'percent', minimumFractionDigits: 1 }),
};
const FMT_CACHE = new Map();
function fmt(shape) {
  const key = CCY + ':' + shape;
  let f = FMT_CACHE.get(key);
  if (!f) FMT_CACHE.set(key, f = new Intl.NumberFormat('de-DE', FMT_SHAPES[shape]()));
  return f;
}
const ccySymbol = () => fmt('money0').formatToParts(0).find(part => part.type === 'currency').value;
// The symbol for a quote currency that isn't the portfolio's.
//
// Only an all-uppercase code is handed to Intl. Not every quote currency in the registry is
// ISO 4217: a London listing quotes in GBp — pence — and Intl does not reject that, it matches
// GBP case-insensitively and hands back "£". Printing a pence figure behind a pound sign would be
// wrong by a factor of a hundred, so a minor-unit code stands in for its own symbol instead. The
// same holds for ZAc, ILA and the rest of that family.
const FOREIGN_SYMBOLS = new Map();
function foreignSymbol(ccy) {
  if (!FOREIGN_SYMBOLS.has(ccy)) {
    let sym = ccy;
    if (ccy === ccy.toUpperCase()) {
      try {
        sym = new Intl.NumberFormat('de-DE', { style: 'currency', currency: ccy })
          .formatToParts(0).find(part => part.type === 'currency').value;
      } catch { /* not a currency Intl knows; the code itself reads fine */ }
    }
    FOREIGN_SYMBOLS.set(ccy, sym);
  }
  return FOREIGN_SYMBOLS.get(ccy);
}
const masked = () => `xxxx ${ccySymbol()}`;
const fmtMoney = v => SHOW_MONEY ? fmt('money0').format(v) : masked();
const fmtMoney2 = v => SHOW_MONEY ? fmt('money2').format(v) : masked();
const fmtMoneyPre = v => SHOW_MONEY ? ccySymbol() + fmt('plain2').format(v) : masked();
const fmtMoneyAdaptive = v => SHOW_MONEY
  ? (Math.abs(v) > 100 ? fmt('money0') : fmt('money2')).format(v) : masked();
const fmtSignedMoneyAdaptive = v => `${v >= 0 ? '+' : ''}${fmtMoneyAdaptive(v)}`;
const fmtShare = v => fmt('percent').format(v);
const fmtPct = v => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
const fmtPP = v => (v >= 0 ? '+' : '') + v.toFixed(1) + ' pp';
const deDate = s => new Date(s).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const pad2 = n => String(n).padStart(2, '0');
// deDate plus a local hour:minute, spelled out by hand rather than through toLocaleString's own
// date+time formatting — de-DE would otherwise insert a comma between the two that "dd.MM.yyyy
// hh:mm" doesn't call for.
const deDateTime = s => { const dt = new Date(s); return `${deDate(s)} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`; };
// One close, in the portfolio currency, with the quote it was converted from beside it — the only
// place on the page the untouched number is visible. Omitted where there is nothing to add: an
// instrument that already trades in the portfolio currency, a hand-maintained file with no raw
// column, or "Show €" switched off, where revealing the figure in brackets would defeat the mask.
function fmtClose(row) {
  const main = fmtMoneyPre(row.close);
  if (!SHOW_MONEY || !(row.raw > 0) || !row.ccy || row.ccy === CCY) return main;
  return `${main} (${foreignSymbol(row.ccy)}${fmt('plain2').format(row.raw)})`;
}

// A range pick re-bases every basis figure onto its start date (see rebaseLots), so the words for
// those figures have to move with it: "invested" is no longer what the number means once the
// comparison starts mid-history. The map and the pie both reconstruct fully; the positions table
// only borrows the start date for its own three range-aware columns (see renderMeta) and never
// calls purLabel/gainLabel, so extending this to it changes nothing else. The closed-positions and
// watch tables are always live — this reads null there and the wording falls back to the lifetime one.
const isChartView = () => VIEW === 'map' || VIEW === 'pie' || VIEW === 'chart' || VIEW === 'positions';
const rangeFrom = () => (isChartView() && AS_FROM) ? AS_FROM : null;
const rangeAt = () => (isChartView() && AS_OF) ? AS_OF : null;
const rangeTo = () => rangeAt() || TODAY;
const purLabel = short => MODE === 'rel' ? `Same money in ${BENCH_LABEL}`
  : rangeFrom() ? `Value on ${deDate(rangeFrom())}`
  : (short ? 'Purchase value' : 'Invested');
const gainLabel = () => MODE === 'rel' ? `Ahead of ${BENCH_LABEL}`
  : rangeFrom() ? `Gain since ${deDate(rangeFrom())}` : 'Unrealised gain';
// The other end of the same pair, so the two read together: "Value on 02.01.2025 → Value on
// 14.08.2026". Only where an end date was actually picked, though. Left alone, the figures are
// Parqet's own latest quotes — dated by the header's "last data update", which is a few days
// behind today — so stamping today's date on them would be a small lie for a small gain.
const curLabel = () => rangeAt() ? `Value on ${deDate(rangeAt())}` : 'Current value';

/* ---------- geometry ---------- */
const TAU = Math.PI * 2;
const pt = (cx, cy, r, a) => [cx + r * Math.cos(a - Math.PI / 2), cy + r * Math.sin(a - Math.PI / 2)];
function wedge(cx, cy, r0, r1, a0, a1) {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  const [x1, y1] = pt(cx, cy, r1, a0), [x2, y2] = pt(cx, cy, r1, a1);
  if (r0 <= 0.01) return `M ${cx} ${cy} L ${x1} ${y1} A ${r1} ${r1} 0 ${large} 1 ${x2} ${y2} Z`;
  const [x3, y3] = pt(cx, cy, r0, a1), [x4, y4] = pt(cx, cy, r0, a0);
  return `M ${x1} ${y1} A ${r1} ${r1} 0 ${large} 1 ${x2} ${y2} L ${x3} ${y3} A ${r0} ${r0} 0 ${large} 0 ${x4} ${y4} Z`;
}
const el = (n, attrs) => {
  const e = document.createElementNS('http://www.w3.org/2000/svg', n);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};

/* ---------- pie ---------- */
const LABEL_MIN_SHARE = 0.003;   // label wedges worth at least 0.3% of the total…
const LABEL_GAP = 14;            // …as long as they still fit this far apart

function renderPie(items, asOf) {
  const svg = document.getElementById('pie');
  const H = 560, cx = 450, cy = 280;
  // The incoming order groups by broker (see build()) so the map's sectors and the positions
  // table read that way — the pie doesn't want that grouping at all, every stock stands on its
  // own regardless of which broker holds it, so it re-sorts by value alone. A copy, since the
  // shared array backs those other views too.
  items = [...items].sort((a, b) => b.cur - a.cur);
  const total = items.reduce((s, d) => s + d.cur, 0);

  // The svg is shared with the map, which shrinks it (width + --map-scale) for a small as-of
  // snapshot — undo that here so a pie drawn right after a shrunk map isn't left tiny for a
  // reason that has nothing to do with the pie's own layout, which never shrinks.
  svg.style.width = '100%';
  svg.style.setProperty('--map-scale', 1);

  const note = document.getElementById('asOfNote');
  if (asOf) {
    note.hidden = false;
    note.innerHTML =
      (asOf.from ? `From <b>${asOf.from}</b> to <b>${asOf.date}</b>: ` : `As of <b>${asOf.date}</b>: `) +
      `<b>${fmtMoney2(asOf.asOfTotal)}</b>` +
      ` (${(asOf.ratio * 100).toFixed(0)}% of today's ${fmtMoney(asOf.currentTotal)})` +
      (asOf.missing.length
        ? ` ${asOf.missing.length} ${asOf.from ? 'omitted for lack of price history at one end of the range' : 'held then but omitted for lack of price history'}: ${asOf.missing.join(', ')}.`
        : '');
  } else {
    note.hidden = true;
  }

  // R is the radius whose wedge area equals a position's CURRENT value (angle is proportional to it).
  // A loser's red band reaches past R, out to the radius that is area-true to its purchase value.
  const ratioOut = d => d.state === 'loss' ? Math.sqrt(d.pur / d.cur) : 1;
  const ratioEnd = d => Math.sqrt(ratioOut(d) ** 2 + Math.abs(d.rel) / d.cur);
  const grow = Math.max(1, ...items.map(ratioEnd));
  const R = Math.min(190, 228 / grow);
  const GAP = 0.75 / R;                              // ~0.75px surface gap between wedges

  let a = 0;
  items.forEach(d => {
    d.a0 = a; a += d.cur / total * TAU; d.a1 = a;
    d.mid = (d.a0 + d.a1) / 2;
    const rPur = R * Math.sqrt(d.pur / d.cur);       // area-true radius for the purchase value
    d.rIn  = d.state === 'gain' ? rPur : (d.state === 'loss' ? R : 0);
    d.rOut = d.state === 'loss' ? rPur : R;
    // realized gain/loss: an area-true band outside everything else
    d.rRel = Math.abs(d.rel) > 0.005 ? Math.sqrt(d.rOut ** 2 + Math.abs(d.rel) * R ** 2 / d.cur) : d.rOut;
  });

  const g = el('g', {});
  const labels = el('g', {});

  const nodes = nodeMap();
  items.forEach(d => {
    const a0 = d.a0 + GAP / 2, a1 = Math.max(d.a1 - GAP / 2, d.a0 + GAP / 2 + 0.0005);
    const stroke = { stroke: 'var(--surface-1)', 'stroke-width': 0.75, 'stroke-linejoin': 'round' };

    // outer band — the gain (inside the rim) or the loss (protruding past it)
    if (d.rOut - d.rIn > 0.5) {
      const outer = el('path', {
        d: wedge(cx, cy, d.rIn, d.rOut, a0, a1),
        fill: d.state === 'loss' ? 'var(--loss-light)' : 'var(--gain-light)', ...stroke,
      });
      g.appendChild(addNode(nodes, d, outer));
    }
    // inner disc — purchase value (gainers) or current value (losers)
    const inner = el('path', {
      d: wedge(cx, cy, 0, Math.max(d.rIn, 0.5), a0, a1),
      fill: sectorFill(d), ...stroke,
    });
    g.appendChild(addNode(nodes, d, inner));

    // realized result — outermost band, green when positive, hatched red when negative
    if (d.rRel - d.rOut > 0.5) {
      const rel = el('path', {
        d: wedge(cx, cy, d.rOut, d.rRel, a0, a1),
        fill: d.rel > 0 ? 'var(--realized)' : 'var(--loss-deep)', ...stroke,
      });
      g.appendChild(addNode(nodes, d, rel));
    }
  });

  // outside labels for the significant wedges, de-collided per side
  const right = [], left = [];
  items.filter(d => d.cur / total >= LABEL_MIN_SHARE).forEach(d => {
    d.rLead = Math.max(R, d.rOut, d.rRel);
    const [, ey] = pt(cx, cy, R + 14, d.mid);
    (Math.cos(d.mid - Math.PI / 2) >= 0 ? right : left).push({ d, ey });
  });
  // keep the largest wedges when a side has more labels than the column can hold
  const capacity = Math.floor((H - 40) / LABEL_GAP);
  [right, left].forEach(arr => {
    if (arr.length > capacity) {
      const keep = new Set([...arr].sort((p, q) => q.d.cur - p.d.cur).slice(0, capacity).map(p => p.d));
      arr.splice(0, arr.length, ...arr.filter(p => keep.has(p.d)));
    }
  });
  const place = (arr, dir) => {
    arr.sort((p, q) => p.ey - q.ey);
    const minGap = LABEL_GAP;
    for (let i = 1; i < arr.length; i++)
      if (arr[i].ey - arr[i - 1].ey < minGap) arr[i].ey = arr[i - 1].ey + minGap;
    const overflow = arr.length ? arr[arr.length - 1].ey - (H - 20) : 0;
    if (overflow > 0) arr.forEach(p => p.ey -= overflow);
    const top = arr.length ? 20 - arr[0].ey : 0;
    if (top > 0) arr.forEach(p => p.ey += top);
    arr.forEach(p => {
      const tx = dir > 0 ? cx + 238 : cx - 238;
      const [sx, sy] = pt(cx, cy, p.d.rLead + 2, p.d.mid);
      const [bx, by] = pt(cx, cy, p.d.rLead + 16, p.d.mid);
      labels.appendChild(el('path', { d: `M ${sx} ${sy} L ${bx} ${by} L ${tx} ${p.ey}`, class: 'leader' }));
      const anchor = dir > 0 ? 'start' : 'end';
      const t1 = el('text', { x: tx + (dir > 0 ? 6 : -6), y: p.ey + 3, class: 'lbl', 'text-anchor': anchor });
      t1.textContent = p.d.label.length > 34 ? p.d.label.slice(0, 33) + '…' : p.d.label;
      labels.appendChild(t1);
    });
  };
  place(right, 1); place(left, -1);

  // the rim itself — the radius at which a wedge's area is its current value
  const rim = el('circle', {
    cx, cy, r: R, fill: 'none', stroke: 'var(--rim)', 'stroke-width': 0.8,
    'pointer-events': 'none',
  });

  svg.setAttribute('aria-label', 'Pie of all positions; the band inside the rim is the gain, ' +
    'a band beyond it a loss, and the outermost bands realised results');
  svg.replaceChildren(g, rim, labels);

  attachTip(items, nodes);

  legendPie(items);
  return nodes;
}

/* ---------- shared chrome: tooltip fragments and placement ----------
   The map/pie tiles and the realised bar describe the same positions from two angles, so the
   rows they have in common are built here once. Each returns HTML, or '' when the fact doesn't
   apply to this position — callers just concatenate and never test for themselves. */
// Every chart hangs its own SVG elements off the positions it draws, and more than one chart can
// be showing the same position object at once — the map and the realised bar both draw a position
// you have sold part of. A `nodes` slot on the position itself cannot hold both: whichever chart
// drew last would win, and the loser's hover would then dim elements belonging to a different
// chart while its own tiles sat untouched. Each renderer keeps its own Map instead, position →
// its elements *in that chart*, and hands it to the matching attach function.
const nodeMap = () => new Map();
const addNode = (map, d, n) => { (map.get(d) || map.set(d, []).get(d)).push(n); return n; };
const nodesOf = (map, d) => map.get(d) || [];

const posNeg = v => v >= 0 ? 'pos' : 'neg';
const tipRow = (label, value, cls) =>
  `<div class="r"><span>${label}</span><b${cls ? ` class="${cls}"` : ''}>${value}</b></div>`;
// `withPrice` puts the current quote and its date beside the name. The map and pie tooltips no
// longer want it: they carry a Purchase price / End price pair of their own further down, and the
// header quote was the same number a second time. The realised bar has no such pair, so its
// tooltip is the one place the quote still earns its space.
// a live price's time and kind, e.g. "14:45 pre-market" — see LIVE_PATH
const liveStamp = d => `${pad2(new Date(d.liveAt).getHours())}:${pad2(new Date(d.liveAt).getMinutes())} ` +
  (/pre-market$/.test(d.liveSource || '') ? 'pre-market' : 'gettex');
// One position's curLabel(): when no end date was picked, its value is dated by its own price —
// "Value at 14:45" for a live price from today, else "Value on" the close it was priced at. Read
// off the live position in ITEMS: a range's reconstruction (computeAsOf) carries no live price and
// dates every position by the range's end, which here is just today.
const isToday = s => new Date(s).toDateString() === new Date().toDateString();
const livePos = d => ITEMS.find(x => x.identifier === d.identifier) || d;
const posCurLabel = d => {
  if (rangeAt()) return curLabel();
  const p = livePos(d);
  return p.livePrice > 0 && p.liveAt && isToday(p.liveAt)
    ? `Value at ${pad2(new Date(p.liveAt).getHours())}:${pad2(new Date(p.liveAt).getMinutes())}`
    : p.lastPriceDate ? `Value on ${deDate(p.lastPriceDate)}` : curLabel();
};
// the newest price known for a position, whatever the range, and where it came from: the live
// quote's own source ("gettex mid", "GOOGL pre-market"), else the symbol whose close it is, else
// the last trade's price — e.g. "€131,54 · gettex mid"
const posPriceStamp = d => {
  const p = livePos(d);
  if (!(p.lastPrice > 0)) return '';
  const src = p.livePrice > 0 ? p.liveSource : p.priceSource ? `${p.priceSource} close` : 'last trade';
  return `${fmtMoneyPre(p.lastPrice)} · ${src}`;
};
const tipHead = (d, withPrice) =>
  `<div class="t">${d.label || d.name}` +
  (withPrice && d.livePrice > 0 ? ` <span class="quote">${fmtMoneyPre(d.livePrice)} · ${liveStamp(d)}</span>`
    : withPrice && d.lastPrice > 0 ? ` <span class="quote">${fmtMoneyPre(d.lastPrice)}` +
    `${d.lastPriceDate ? ' · ' + d.lastPriceDate : ''}</span>` : '') + '</div>' +
  (d.label && d.label !== d.name ? `<div class="full">${d.name}</div>` : '');
// when the position was sold out of, and at what price
const tipSaleRows = d =>
  (d.soldShares > 0 && d.lastSell
    ? tipRow('Sold at', d.lastSell.slice(0, 10) +
        (d.sellCount > 1 ? ` (last of ${d.sellCount})` : '')) : '') +
  (d.sellPrice > 0
    ? tipRow('Sell price', fmtMoney2(d.sellPrice) +
        (d.split !== 1 ? ` → ${fmtMoney2(d.sellPrice / d.split)} split-adj.` : '')) : '');
// in vs.-World mode the position's own IRR only means something next to the index's
const tipIrrRow = (d, cagrLabel) => {
  if (!Number.isFinite(d.irr)) return '';
  if (MODE === 'rel' && Number.isFinite(d.benchIrr))
    return tipRow('Annualized (XIRR) vs. World', fmtPP(d.irr - d.benchIrr), posNeg(d.irr - d.benchIrr));
  return tipRow(d.irrExact ? 'Annualized (XIRR)' : cagrLabel, fmtPct(d.irr), posNeg(d.irr));
};

// Keep a popover inside the viewport: prefer down-right of the pointer, flip to the other side
// when it would overflow, and clamp so it can never render past an edge.
function placeTip(tip, wrapEl, e) {
  const r = wrapEl.getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight, PAD = 8, OFF = 14;
  let x = e.clientX + OFF;
  if (x + w > innerWidth - PAD) x = e.clientX - OFF - w;
  x = Math.min(Math.max(x, PAD), Math.max(PAD, innerWidth - w - PAD));
  let y = e.clientY + OFF;
  if (y + h > innerHeight - PAD) y = e.clientY - OFF - h;
  y = Math.min(Math.max(y, PAD), Math.max(PAD, innerHeight - h - PAD));
  tip.style.left = (x - r.left) + 'px';
  tip.style.top = (y - r.top) + 'px';
}

// A sparkline of the position's own price across the range now selected, drawn into the map and
// pie tooltips. Built per hover like every other line of that tooltip — the work is a filter and
// a divide over a few hundred already-parsed rows, which costs less than the string concatenation
// around it, and it is what lets the graph follow the range picker without re-rendering the map.
//
// Returns '' rather than a placeholder when there is nothing to draw: an instrument with no price
// file, or a series that simply has not arrived yet. A tooltip one row shorter is a better answer
// than an empty box where a graph should be.
// What a share cost and what it is worth: the volume-weighted price actually paid for the shares
// still held, against the close at the end of the window the tooltip describes — the same close
// the sparkline below ends on, so the figure and the line agree about which window is on screen.
//
// The two come from different places and can appear independently. The paid price is purAbs over
// the share count, both of which describe the shares held *now* (or on the range's end date), so
// it follows partial sales without a walk of its own; it carries no foreign quote because the
// trade log books in the portfolio currency and there is no original number to show. The end
// price needs a cached series and is blank until one arrives, exactly as the graph is.
function priceRows(d) {
  const rows = priceWindow(d, rangeFrom(), rangeTo());
  const paid = (d.purAbs > 0 && d.shares > 0) ? d.purAbs / d.shares : NaN;
  const end = rows && rows[rows.length - 1];
  const priceOn = end ? end.close : NaN;
  const priceText = end
    ? `${fmtMoneyAdaptive(priceOn)}${SHOW_MONEY && end.raw > 0 && end.ccy && end.ccy !== CCY
      ? ` (${foreignSymbol(end.ccy)}${(Math.abs(end.raw) > 100 ? fmt('plain0') : fmt('plain2')).format(end.raw)})`
      : ''}`
    : '';
  // per share, in % of the price paid, and for all the shares held — all three since the purchase,
  // so the total is the shares times the per-share change, not d.gain (the range's, on a range pick)
  const priceChange = Number.isFinite(paid) && Number.isFinite(priceOn) && paid > 0
    ? tipRow('Price change', `${fmtSignedMoneyAdaptive(priceOn - paid)} (${fmtPct((priceOn - paid) / paid * 100)} ${fmtSignedMoneyAdaptive(d.shares * (priceOn - paid))})`, posNeg(priceOn - paid))
    : '';
  if (VIEW !== 'map') {
    return (Number.isFinite(paid) ? tipRow('Purchase price', fmtMoneyPre(paid)) : '') +
      (end ? tipRow('<em>To</em> price', fmtClose(end)) : '');
  }
  return (Number.isFinite(paid) ? tipRow('Purchase price', fmtMoneyAdaptive(paid)) : '') +
         (end ? tipRow(`Price on ${deDate(end.date)}`, priceText) : '') +
         (VIEW === 'map' ? priceChange : '');
}

const SPARK = { w: 208, h: 46, pad: 3, max: 90 };
function sparkline(d) {
  try {
    return sparkSvg(d);
  } catch (err) {
    // Decoration must never take the tooltip's figures down with it. This runs inside the
    // pointerenter handler that builds tip.innerHTML, and anything thrown here would skip the
    // classList.add('on') below it — the whole popup would vanish over a graph that failed.
    reportError('sparkline', err);
    return '';
  }
}
function sparkSvg(d) {
  // Two lines, each on a timeline and a scale of its own across the full width: the range picked
  // (rangeFrom/rangeTo, the window the figures above describe) in colour, and behind it in grey
  // the position since its first buy up to the same end — the tooltip's "Range" and "Total".
  // A one-day range has nothing to draw, and no range is no range line: then the total line alone
  // is the graph, still grey — colour means the range.
  const to = rangeTo();
  const firstBuy = dealsOf(d).reduce((m, t) => (!m || t.datetime < m) ? t.datetime : m, '').slice(0, 10);
  const total = firstBuy ? pricePath(d, firstBuy, to) : null;
  const range = rangeFrom() && !(AS_SPAN && AS_SPAN.key === '1d') ? pricePath(d, rangeFrom(), to) : null;
  if (!total && !range) { warmSeries(d); return ''; }   // not loaded yet — have it ready for next time
  const main = range || total, back = range ? total : null;

  const { w, h } = SPARK;
  const fg = sparkLine(main);
  const zero = fg.lo <= 0 && fg.hi >= 0
    ? `<line x1="0" y1="${fg.y(0).toFixed(1)}" x2="${w}" y2="${fg.y(0).toFixed(1)}" class="sparkzero"/>` : '';
  return `<div class="sparkwrap"><svg class="spark ${main[main.length - 1].pct >= 0 ? 'pos' : 'neg'}" ` +
    `viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">` +
    `${zero}${back ? totalPaths(back, rangeFrom()) : ''}` +
    `<path${range ? '' : ' class="sparktotal"'} d="${fg.dAttr}"/>${sparkMarks(d, main, fg.x, fg.y)}</svg></div>`;
}

// The grey since-buy line behind a range's: from the range's start date on, the part the range
// covers, it turns to the text colour (black, or white in the dark theme).
function totalPaths(path, from) {
  const line = sparkLine(path);
  const at = lastIndexAtOrBefore(path, from);
  if (at <= 0) return `<path class="sparktotal inrange" d="${line.dAttr}"/>`;  // range starts before the first buy
  const [before, after] = line.split(at);
  return `<path class="sparktotal" d="${before}"/><path class="sparktotal inrange" d="${after}"/>`;
}

// One path across the sparkline's full width and height. x is keyed to the position in the
// *whole* window, not to the drawn point's place in the strided list — so a trade marker and the
// line agree about where a date sits even though only every nth close is actually plotted.
// Strided to at most SPARK.max points (seven years of closes is ~1800, and past a couple of
// hundred they land closer together than the line is wide); the last point is always kept, so
// the line ends where the figures above it say it does.
function sparkLine(path) {
  const { w, h, pad } = SPARK;
  const lo = Math.min(...path.map(p => p.pct)), hi = Math.max(...path.map(p => p.pct));
  const span = hi - lo || 1;                       // a dead-flat line sits on the middle, not at 0/0
  const x = i => pad + i * (w - 2 * pad) / Math.max(1, path.length - 1);
  const y = v => h - pad - (v - lo) / span * (h - 2 * pad);
  const step = Math.ceil(path.length / SPARK.max);
  const keep = path.map((p, i) => i).filter(i => i % step === 0);
  if (keep[keep.length - 1] !== path.length - 1) keep.push(path.length - 1);
  const draw = ix => ix.map((i, n) => `${n ? 'L' : 'M'}${x(i).toFixed(1)} ${y(path[i].pct).toFixed(1)}`).join(' ');
  // split at index `at`: the part before it, and the part from it on — both carry the point at
  // `at` itself, so the two meet without a gap
  const split = at => [draw([...keep.filter(i => i < at), at]),
                       draw([at, ...keep.filter(i => i > at)])];
  return { x, y, lo, hi, dAttr: draw(keep), split };
}

// The buys and sells that happened inside the window, as dots on the line. One dot per date
// rather than per trade — a savings plan can book several on one day, and they would stack into
// an unreadable blob — coloured by what that day held: green bought, red sold, neutral for a day
// that did both. Each sits on the close the price path shows for its own date (the last close at
// or before it, so a trade booked on a holiday lands on the session the line actually draws).
function sparkMarks(d, path, x, y) {
  const first = path[0].date, last = path[path.length - 1].date;
  const byDate = new Map();
  for (const t of dealsOf(d)) {
    const day = t.datetime.slice(0, 10);
    if (day < first || day > last) continue;
    const at = byDate.get(day) || byDate.set(day, { buy: false, sell: false }).get(day);
    at[t.type === 'sell' ? 'sell' : 'buy'] = true;
  }
  if (!byDate.size) return '';
  return [...byDate].map(([day, kind]) => {
    const i = lastIndexAtOrBefore(path, day);
    if (i < 0) return '';
    const cls = kind.buy && kind.sell ? 'both' : kind.sell ? 'sell' : 'buy';
    return `<circle class="sparkmark ${cls}" cx="${x(i).toFixed(1)}" cy="${y(path[i].pct).toFixed(1)}" r="2.2"/>`;
  }).join('');
}

// Pull a position's price file into the series cache without waiting for it. The tooltip cannot
// await, so the first hover on a cold cache draws no graph and asks for the file; by the second
// it is there. renderMap also calls this for everything on screen, which in practice means the
// first hover already has it.
function warmSeries(d) {
  loadSeries(seriesKey(d));
}

// what a position tooltip's gain row is: the range's change, the lead over the index, or the gain
// on what is held — and with the "All" switch on, a position that has sold before counts those
// sales in too (see addRealised), which the label has to say
function gainRowLabel(d) {
  const base = VIEW === 'map' && rangeFrom() ? 'Change' : MODE === 'rel' ? 'Ahead by'
    : rangeFrom() ? 'Over the range' : 'Unrealised';
  if (!(ALL_TRADES && d.sellCount)) return base;
  return base === 'Unrealised' ? 'All trades' : `${base} (all trades)`;
}

function attachTip(items, nodes) {
  const svg = document.getElementById('pie');
  const tip = document.getElementById('tip');
  // #tip lives inside #chartBody, but #chartBody isn't positioned — its containing block is
  // really .chartwrap, one level up, past the whole chart-bar header row. Using #chartBody's own
  // rect here (as this did) discounts that header's height from every placeTip() calculation,
  // rendering the tooltip that much too high — close enough to slide over the cursor that started
  // it. .closest('.chartwrap') is the same fix renderClosed() already needed for this same tip.
  const wrapEl = svg.closest('.chartwrap');
  items.forEach(d => nodesOf(nodes, d).forEach(n => {
    n.style.cursor = 'pointer';
    n.addEventListener('click', () => openDetail(d));
    n.addEventListener('pointerenter', e => {
      tip.innerHTML =
        tipHead(d, false) +
        `<div class="pf">${[d.depot, posPriceStamp(d)].filter(Boolean).join(' · ')}</div>` +
        tipRow('Share', fmtShare(d.share)) +
        // with a range picked: the range's own block, then the same position since its purchase;
        // without one, everything is since the purchase and the tooltip is one "Total" block
        `<div class="sep">${rangeFrom() ? 'Range' : 'Total'}</div>` +
        tipRow(purLabel(true), fmtMoney2(d.pur)) +
        tipRow(posCurLabel(d), fmtMoney2(d.cur)) +
        (d.state === 'flat' ? '' :
          tipRow(gainRowLabel(d), `${fmtMoney2(d.gain)} (${fmtPct(d.ret)})`, posNeg(d.gain))) +
        // each block's annualised figure extrapolates that block's change, so it closes it
        (rangeFrom() ? tipIrrRow(d, 'Annualised (CAGR)') + `<div class="sep">Total</div>` : '') +
        priceRows(d) +
        tipIrrRow(rangeFrom() ? { ...d, irr: d.irrTotal, benchIrr: NaN } : d, 'Annualised (CAGR)') +
        (d.divHeld > 0 ? tipRow('Dividends', fmtMoney2(d.divHeld), 'income') : '') +
        (Math.abs(d.relPre) > 0.005
          ? tipSaleRows(d) +
            tipRow('Realised (pre-tax)', fmtMoney2(d.relPre), d.relPre >= 0 ? 'realized' : 'neg')
          : '') +
        sparkline(d);
      tip.classList.add('on');
      placeTip(tip, wrapEl, e);
      items.forEach(o => nodesOf(nodes, o).forEach(m => m.style.opacity = o === d ? 1 : 0.35));
    });
    n.addEventListener('pointermove', e => placeTip(tip, wrapEl, e));
    n.addEventListener('pointerleave', () => {
      tip.classList.remove('on');
      items.forEach(o => nodesOf(nodes, o).forEach(m => m.style.opacity = 1));
    });
  }));
}

function legendPie(items) {
  const legend = document.getElementById('legend');
  const mk = (bg, core, text) => {
    const div = document.createElement('div'); div.className = 'item';
    div.innerHTML = `<span class="swatch" style="background:${bg}"><i style="background:${core}"></i></span><span>${text}</span>`;
    return div;
  };
  // one swatch per sector actually on screen, in the same fixed order the map's sectors use, so
  // the two charts read as the same colour language rather than each inventing its own — and,
  // unlike the other rows below, clickable: it's the one place on the page a sector's colour can
  // actually be changed, so it gets the pointer cursor and a title to say so.
  const sectors = [...new Set(items.map(sectorOf))].sort((a, b) => sectorRank(a) - sectorRank(b));
  const sectorSwatches = sectors.map(s => {
    const div = mk(sectorHsl(s), sectorHsl(s), s);
    div.style.cursor = 'pointer';
    div.title = `Change ${s}'s colour`;
    div.addEventListener('click', () => openColorPicker(s, div));
    return div;
  });
  legend.replaceChildren(
    ...sectorSwatches,
    mk('var(--gain-light)', 'var(--gain-light)', 'Unrealised gain — light green band inside the rim'),
    mk('var(--loss-light)', 'var(--loss-light)', 'Unrealised loss — light red band beyond the rim'),
    mk('var(--realized)', 'var(--realized)', 'Realised gain — green band outside'),
    mk('var(--loss-deep)', 'var(--loss-deep)', 'Realised loss — dark red band outside'),
  );
}

// The registry's sector colours (api/sector-colors) are an override layer on top of the built-in SECTOR_HUE/SECTOR_TINT
// defaults (see SECTOR_COLOR_OVERRIDE, above sectorHue) — a sector with no row here just keeps
// whatever the defaults already gave it. This is the curated, shared starting point every
// browser sees before it has picked any colours of its own — see loadSectorColors below for what
// takes over once it has.
function applySectorColors(text) {
  SECTOR_COLOR_OVERRIDE = new Map(
    parseCSV(text || '').map(r => [r.sector, { hue: num(r.hue), sat: num(r.sat) }]));
}
// localStorage first, the file only as the fallback for a browser that has never picked a colour
// (or one whose stored value came back malformed) — the mirror image of the range picker's own
// saveRangeState/restoreRangeState further down, same key prefix, same try/catch-and-shrug.
const SECTOR_COLORS_KEY = 'portfolioviz.sectorColors';
function loadSectorColors(fileText) {
  try {
    const saved = localStorage.getItem(SECTOR_COLORS_KEY);
    if (saved != null) { SECTOR_COLOR_OVERRIDE = new Map(Object.entries(JSON.parse(saved))); return; }
  } catch { /* malformed, or storage inaccessible (private browsing) — fall back to the file */ }
  applySectorColors(fileText);
}
// Company logos (scripts/logos.py), a view concern like the sector colours: which instruments have
// one, and its shape. The SVG itself is fetched by the browser as an image — never inlined, so a
// script in one never runs — under a URL that changes with it (?v=), so it is cached for good.
let LOGOS = new Map();                    // instrument id -> { v, aspect }
function loadLogos(text) {
  // no text when the route is missing (a server not restarted since logos came): no logos, no error
  LOGOS = new Map(text ? parseCSV(text).map(r => [r.id, { v: r.updated, aspect: num(r.aspect) || 1 }]) : []);
}
const logoUrl = (id, l) => `api/logo?id=${encodeURIComponent(id)}&v=${encodeURIComponent(l.v)}`;
// A logo for a table row: its visible part (LOGO_CROP) fitted into a square of the text's line
// height, centred, like the map's badge — the image placed inside a clipping box, sizes in em.
const LOGO_ROW_H = 1.2;
function logoHtml(d) {
  const id = seriesKey(d), l = LOGOS.get(id);
  if (!l) return '';
  const c = LOGO_CROP.get(id) || { x0: 0, y0: 0, x1: 1, y1: 1 };
  const aspect = l.aspect * (c.x1 - c.x0) / (c.y1 - c.y0);
  const w = aspect >= 1 ? LOGO_ROW_H : LOGO_ROW_H * aspect, h = w / aspect;
  const fullH = h / (c.y1 - c.y0), fullW = fullH * l.aspect;
  const em = v => `${v.toFixed(3)}em`;
  return `<span class="rowlogo" style="width:${em(LOGO_ROW_H)};height:${em(LOGO_ROW_H)}">` +
    `<span class="rowclip" style="width:${em(w)};height:${em(h)}">` +
    `<img src="${logoUrl(id, l)}" alt="" loading="lazy" style="width:${em(fullW)};height:${em(fullH)};` +
    `left:${em(-c.x0 * fullW)};top:${em(-c.y0 * fullH)}"></span></span>`;
}
// Many logos sit inside empty margins of their own canvas. Once, after load, each is drawn to a
// canvas and its visible part measured — fractions of its width and height — so the map's badge
// can hug the artwork. Where that fails (no canvas, a browser that will not draw an SVG without a
// size), the logo just keeps its margins. Same URL as the map's <image>, so it is one download.
const LOGO_CROP = new Map();              // instrument id -> { x0, y0, x1, y1 }
function measureLogos() {
  if (typeof Image === 'undefined') return;
  const jobs = [...LOGOS].map(([id, l]) => new Promise(done => {
    const img = new Image();
    img.onerror = () => done();
    img.onload = () => {
      try {
        const cw = Math.max(1, Math.round(l.aspect >= 1 ? 240 : 240 * l.aspect));
        const ch = Math.max(1, Math.round(l.aspect >= 1 ? 240 / l.aspect : 240));
        const cv = document.createElement('canvas');
        cv.width = cw; cv.height = ch;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, cw, ch);
        const px = ctx.getImageData(0, 0, cw, ch).data;
        let x0 = cw, y0 = ch, x1 = -1, y1 = -1;
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          if (px[(y * cw + x) * 4 + 3] > 12) {
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
        }
        if (x1 >= x0 && y1 >= y0) LOGO_CROP.set(id, { x0: x0 / cw, y0: y0 / ch, x1: (x1 + 1) / cw, y1: (y1 + 1) / ch });
      } catch { /* not measurable here: drawn with its margins */ }
      done();
    };
    img.src = logoUrl(id, l);
  }));
  Promise.all(jobs).then(() => {
    if (!LOGO_CROP.size) return;
    if (VIEW === 'map') show(VIEW);
    else if (VIEW === 'positions') renderMeta(ITEMS, CLOSED);
  });
}

function saveSectorColors() {
  try {
    localStorage.setItem(SECTOR_COLORS_KEY, JSON.stringify(Object.fromEntries(SECTOR_COLOR_OVERRIDE)));
  } catch { /* private browsing, storage disabled — the pick just won't survive a reload */ }
}

// Renamed labels (see startRenaming, on the Positions table). Keyed by identifier (the ISIN),
// same reason every other by-instrument lookup here is — a display name only means anything tied
// to which instrument it's for. localStorage only: the registry's own "display"
// column is the curated source of truth for a name (see CLAUDE.md), and nothing in the
// browser can write back to it — this is a per-viewer relabelling, not an edit to the registry.
const LABEL_OVERRIDES_KEY = 'portfolioviz.labelOverrides';
let LABEL_OVERRIDES = new Map();
function loadLabelOverrides() {
  try {
    const saved = localStorage.getItem(LABEL_OVERRIDES_KEY);
    if (saved != null) LABEL_OVERRIDES = new Map(Object.entries(JSON.parse(saved)));
  } catch { /* malformed, or storage inaccessible — no overrides, same as never having renamed */ }
}
function saveLabelOverrides() {
  try {
    localStorage.setItem(LABEL_OVERRIDES_KEY, JSON.stringify(Object.fromEntries(LABEL_OVERRIDES)));
  } catch { /* private browsing, storage disabled — the rename just won't survive a reload */ }
}
// Applied to ITEMS and CLOSED right after ingest() rebuilds them (see load()) — both draw from the
// same registry-driven displayName(), so a rename made once here is what every reader of `d.label`
// downstream sees (the map, the pie, this table, the detail dialog), not just the row it was typed
// into.
function applyLabelOverrides(items) {
  items.forEach(d => { const over = LABEL_OVERRIDES.get(d.identifier); if (over) d.label = over; });
}

/* ---------- sector colour picker ----------
   The legend's sector swatches (above) are the one place a sector's colour can be changed. Every
   cell is the sector's own hue/saturation grid: hue down the rows (8 steps around the full
   circle), saturation across the columns (8 steps), lightness pinned to whatever --core-l resolves
   to right now so the grid matches the pastel look every other sector already has on screen. */
const CP_HUES = 8, CP_SATS = 8;
function openColorPicker(sector, anchorEl) {
  const dlg = document.getElementById('colorPicker');
  document.getElementById('cpTitle').textContent = `Colour for ${sector}`;
  const lit = (getComputedStyle(document.documentElement).getPropertyValue('--core-l') || '').trim() || '55%';
  const current = SECTOR_COLOR_OVERRIDE.get(sector);
  const cells = [];
  for (let row = 0; row < CP_HUES; row++) {
    const hue = row * 360 / CP_HUES;
    for (let col = 0; col < CP_SATS; col++) {
      const sat = Math.round((col + 1) * 100 / CP_SATS);
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = 'cp-cell' +
        (current && Math.round(current.hue) === Math.round(hue) && current.sat === sat ? ' current' : '');
      cell.style.background = `hsl(${hue}deg ${sat}% ${lit})`;
      cell.setAttribute('aria-label', `hue ${Math.round(hue)}°, saturation ${sat}%`);
      cell.addEventListener('click', () => { dlg.close(); pickSectorColor(sector, hue, sat); });
      cells.push(cell);
    }
  }
  document.getElementById('cpGrid').replaceChildren(...cells);
  dlg.showModal();
}
document.getElementById('cpClose').addEventListener('click', () => document.getElementById('colorPicker').close());
document.getElementById('colorPicker').addEventListener('click', e => {
  if (e.target.id === 'colorPicker') e.target.close();       // click the backdrop
});

function pickSectorColor(sector, hue, sat) {
  SECTOR_COLOR_OVERRIDE.set(sector, { hue, sat });
  redrawEverything();
  saveSectorColors();
}

/* ---------- table + headline figures ---------- */
// Where a position's prices actually come from, compact enough for a table cell: the provider's
// initial and its own symbol, e.g. "Y-HY9H.F". The exchange suffix is kept — two listings of one
// instrument differ only by it (XNAS.DE vs IE00BMFKG444.SG), and that is exactly what this column
// exists to disambiguate. Anything with no quotable source gets a dash.
const SOURCE_LETTER = { yahoo: 'Y', manual: 'M' };
// Yahoo's own quote page for the exact symbol update_prices.py and the live-index widget already
// fetch by — the one source here with a page of its own to send anyone to; a manually-kept price
// has no such page, so its tag stays plain text.
const yahooQuoteUrl = symbol => `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`;
function sourceTag(d) {
  const s = SOURCES.get(d.identifier);
  if (!s) return '–';
  const letter = SOURCE_LETTER[s.source] || (s.source || '?').slice(0, 1).toUpperCase();
  const tag = s.symbol ? `${letter}-${s.symbol}` : letter;
  return s.source === 'yahoo' && s.symbol
    ? `<a href="${yahooQuoteUrl(s.symbol)}" target="_blank" rel="noopener noreferrer" title="Open ${s.symbol} on Yahoo Finance">${tag}</a>`
    : tag;
}
/* ---------- sortable tables ----------
   Click a header to sort, click again to reverse. One implementation for all four tables, working
   on the rendered <tr> nodes rather than on the data behind them. The tables hold different objects
   — positions, closed positions, trades, registry rows — so a comparator per column per table would
   be four times the code and four chances for a column and its comparator to drift apart. What a
   cell says is what it sorts by.

   Subtotal rows are not sorted and not moved. In the positions table they delimit the depot
   groups, so rows are sorted *within* each group and the subtotal stays pinned at the end of its
   own — the grouping the table is built around survives. A table without them is simply one group.

   The sort outlives a re-render: every renderer re-fills its tbody and then calls applySort, so
   flipping "Show €" or picking a date doesn't silently drop the order back to the default. */
const SORTS = new Map();                  // table id → { col, dir } while a sort is in force

// The order each table is drawn in before any click, named by its header so the header can say so
// from the start: biggest first for figures, newest first for trades, A→Z for names. Applying it
// is what makes the bold header true — the renderers' own pre-sorts merely agree with it.
const DEFAULT_SORTS = {
  tbl: ['Current value', -1],
  tblClosedPositions: ['Realised (pre-tax)', -1],
  tblTrades: ['Date', -1],
  tblWatch: ['Position', 1],
};

// A cell's text as something orderable, or null for "no value" — a dash is the absence of a figure,
// not a small one, so those rows sit at the bottom whichever direction is asked for.
//
// Two number conventions land here and both have to parse: German (1.924,90) out of Intl, and plain
// dot-decimals (+150.1%) out of toFixed. Whichever separator appears *last* is the decimal one; with
// only dots present, a run of three-digit groups is thousands and anything else is a decimal point.
function cellValue(td) {
  const t = (td ? td.textContent : '').trim();
  if (!t || t === '\u2013' || t === '-') return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t;             // ISO dates already sort lexically
  const num = t.replace(/[^\d.,+-]/g, '');
  if (/\d/.test(num)) {
    const comma = num.lastIndexOf(','), dot = num.lastIndexOf('.');
    const plain = comma > dot ? num.replace(/\./g, '').replace(',', '.')
      : (comma < 0 && /^[+-]?\d{1,3}(\.\d{3})+$/.test(num)) ? num.replace(/\./g, '')
      : num.replace(/,/g, '');
    const v = parseFloat(plain);
    if (Number.isFinite(v)) return v;
  }
  return t.toLowerCase();
}

const isSubRow = tr => tr.className === 'sub' || (tr.classList && tr.classList.contains('sub'));

function rowSorter(col, dir) {
  return (r1, r2) => {
    const a = cellValue(r1.children[col]), b = cellValue(r2.children[col]);
    if (a === null || b === null) return a === b ? 0 : (a === null ? 1 : -1);
    if (typeof a === 'number' && typeof b === 'number') return (a - b) * dir;
    return String(a).localeCompare(String(b), 'de') * dir;
  };
}

function applySort(id) {
  const st = SORTS.get(id);
  const tbody = document.querySelector(`#${id} tbody`);
  if (!tbody) return;
  markSortHeaders(id, st);
  if (!st) return;
  const out = [], group = [];
  const flush = tail => {
    group.sort(rowSorter(st.col, st.dir));
    out.push(...group, ...(tail ? [tail] : []));
    group.length = 0;
  };
  for (const tr of [...tbody.children]) {
    if (tr.classList.contains('txedit')) continue;    // an open transaction editor closes on re-sort
    isSubRow(tr) ? flush(tr) : group.push(tr);
  }
  flush(null);
  tbody.replaceChildren(...out);
}

function markSortHeaders(id, st) {
  const ths = document.querySelectorAll(`#${id} thead th`);
  ths.forEach((th, i) => {
    th.classList.toggle('sorted', !!st && st.col === i);
    th.classList.toggle('desc', !!st && st.col === i && st.dir < 0);
  });
}

// Wired once at startup. The first click on a column picks the direction that column is most often
// wanted in — biggest first for figures, A→Z for names — decided from the data rather than from a
// hand-kept list of which column is which; a second click reverses whatever that was.
function makeSortable(id) {
  const [defLabel, defDir] = DEFAULT_SORTS[id] || [];
  document.querySelectorAll(`#${id} thead th`).forEach((th, i) => {
    if (th.classList.contains('nosort')) return;     // e.g. the logo column: nothing to sort by
    th.classList.add('sortable');
    if (th.textContent.trim() === defLabel && !SORTS.has(id)) SORTS.set(id, { col: i, dir: defDir });
    th.addEventListener('click', () => {
      const st = SORTS.get(id);
      let dir;
      if (st && st.col === i) dir = -st.dir;
      else {
        const first = [...document.querySelector(`#${id} tbody`).children]
          .filter(tr => !isSubRow(tr)).map(tr => cellValue(tr.children[i]))
          .find(v => v !== null);
        dir = typeof first === 'number' ? -1 : 1;
      }
      SORTS.set(id, { col: i, dir });
      applySort(id);
    });
  });
}

// Populated by show()'s 'positions' branch — identifier → computeAsOf's own `pur` for the range's
// start date, the same rebased-lots figure the map/pie already measure a range from — rather
// than recomputed here, since that needs a fetch per instrument's price series and renderMeta
// itself has to stay synchronous for its other callers (load(), redrawEverything()). Empty
// whenever no range is picked, or the table hasn't been shown since one was — rangeFrom() being
// null is what actually gates its use below, this just holds whatever the last resolved range's
// figures were.
let START_VALUE_MAP = new Map();

function renderMeta(items, closed = []) {
  const tb = document.querySelector('#tbl tbody');
  const trs = [];
  // One flat list, deliberately not grouped by depot (see renderClosedPositions,
  // which never was) — a position's own Depot column already says which depot holds it,
  // and one overall total below is the summary, not one per broker.
  let sumStart = 0;
  items.forEach(d => {
    // Start value: the map/pie's own rebased-lots figure (computeAsOf's `pur`) — whatever was
    // already held before the range started counts from its value then, whatever's been bought
    // or sold since counts from what it actually cost, so a position touched mid-range blends
    // the two rather than pretending it was all bought (or all held) on one date. Falls back to
    // the real purchase value with no range picked, which makes Unrealised/Return below collapse
    // back to exactly what they always were: gain/return since actual purchase, not since some
    // date. Purchase value, Current value and Realised are deliberately untouched by any of this
    // — they mean the same thing regardless of range.
    const startValue = rangeFrom() ? (START_VALUE_MAP.get(d.identifier) ?? d.pur) : d.pur;
    sumStart += startValue;
    const rangeGain = d.cur - startValue;
    const flat = !(startValue > 0) || Math.abs(rangeGain) < 0.005;
    const cls = flat ? '' : rangeGain > 0 ? 'pos' : 'neg';
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td>${d.depot}</td>` +
      `<td class="src">${sourceTag(d)}</td>` +
      `<td class="isin">${d.identifier}</td>` +
      `<td class="logocell">${logoHtml(d)}</td>` +
      `<td class="posname dotcell"><span class="dot" style="background:${sectorFill(d)}"></span>` +
      `<span class="poslabel" title="Double-click to rename">${d.label}</span></td>` +
      `<td>${d.shares.toLocaleString('de-DE')}</td>` +
      `<td>${fmtMoney2(d.pur)}</td><td>${fmtMoney2(startValue)}</td><td>${fmtMoney2(d.cur)}</td>` +
      `<td class="${cls}">${flat ? '–' : fmtMoney2(rangeGain)}</td>` +
      `<td class="${cls}">${flat ? '–' : fmtPct(startValue > 0 ? rangeGain / startValue * 100 : 0)}</td>` +
      `<td class="${d.relPre > 0 ? 'realized' : d.relPre < 0 ? 'neg' : ''}">` +
      `${Math.abs(d.relPre) > 0.005 ? fmtMoney2(d.relPre) : '–'}</td>`;
    // a single click opens the detail dialog, same as ever; a double-click on the label itself
    // renames instead — the pending single-click's openDetail is cancelled if a second click
    // (i.e. the start of a dblclick) arrives before its own short delay fires, so a real
    // double-click never also flashes the dialog open first.
    const posCell = tr.querySelector('.posname');
    let clickTimer = null;
    posCell.addEventListener('click', () => {
      if (clickTimer) clearTimeout(clickTimer);
      clickTimer = setTimeout(() => { clickTimer = null; openDetail(d); }, 300);
    });
    posCell.querySelector('.poslabel').addEventListener('dblclick', e => {
      e.stopPropagation();
      if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
      startRenaming(posCell, d);
    });
    trs.push(tr);
  });
  // positions with no prices (UNPRICED, still held): listed, but in no figure — the total included
  UNPRICED.filter(d => !d.sold).forEach(d => {
    const tr = document.createElement('tr');
    tr.className = 'unpriced';
    tr.title = 'No prices (price source "manual") — left out of every figure and total';
    tr.innerHTML = `<td>${d.depot}</td><td class="src">no prices</td><td class="isin">${d.identifier}</td>` +
      `<td class="logocell">${logoHtml(d)}</td><td class="posname">${d.label}</td><td>${d.shares.toLocaleString('de-DE')}</td>` +
      `<td>${fmtMoney2(d.purAbs)}</td>` + '<td>–</td>'.repeat(5);
    tr.querySelector('.posname').addEventListener('click', () => openDetail(d));
    trs.push(tr);
  });
  const s = totals(items);
  const sGain = s.cur - sumStart;
  const tr = document.createElement('tr'); tr.className = 'sub';
  tr.innerHTML = `<td colspan="6">Total</td>` +
    `<td>${fmtMoney2(s.pur)}</td><td>${fmtMoney2(sumStart)}</td><td>${fmtMoney2(s.cur)}</td>` +
    `<td class="${sGain >= 0 ? 'pos' : 'neg'}">${fmtMoney2(sGain)}</td>` +
    `<td class="${sGain >= 0 ? 'pos' : 'neg'}">${sumStart > 0 ? fmtPct(sGain / sumStart * 100) : '–'}</td>` +
    `<td class="${s.rel > 0 ? 'realized' : s.rel < 0 ? 'neg' : ''}">${fmtMoney2(s.rel)}</td>`;
  trs.push(tr);
  tb.replaceChildren(...trs);
  applySort('tbl');
  renderClosedPositions();

  // The headline tiles are live figures — unless a range is in force on a view that uses it, where
  // they are the range's (refreshHeader, once computeAsOf has the series it needs). Drawing the live
  // ones here as well would flash the lifetime gain under a "Gain since …" label until then.
  if (!headerRanged()) renderHeaderTotals(ITEMS, CLOSED);

  document.getElementById('loader').hidden = true;
  document.getElementById('app').hidden = false;
}

// Swaps the dbl-clicked .poslabel span (see renderMeta) for a text input pre-filled with the
// current label. Enter or a blur commits; Escape cancels. Committing stores the override and
// redraws everything — the same shape pickSectorColor already uses for its own localStorage-only
// edit — rather than patching just this one cell, since the same identifier can show up in the
// map, the pie and the detail dialog too.
function startRenaming(cell, d) {
  const span = cell.querySelector('.poslabel');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'poslabel-input';
  input.value = d.label;
  cell.replaceChild(input, span);
  input.focus();
  input.select();
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    if (commit && val && val !== d.label) {
      LABEL_OVERRIDES.set(d.identifier, val);
      saveLabelOverrides();
      applyLabelOverrides(ITEMS);
      applyLabelOverrides(CLOSED);
      applyLabelOverrides(UNPRICED);
      redrawEverything();
    } else {
      renderMeta(ITEMS, CLOSED);
    }
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  // without these the row's own click/dblclick listeners would fire again while typing
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('dblclick', e => e.stopPropagation());
}

// A flat list — deliberately not grouped by depot like the open-positions table above, since
// a closed position's own depot is already a column and there's nothing to subtotal that the
// realised bar doesn't already show. CLOSED is pre-sorted by realised gain (build()), kept as-is.
function renderClosedPositions() {
  const tb = document.querySelector('#tblClosedPositions tbody');
  tb.replaceChildren(...CLOSED.map(d => {
    const ret = d.invested > 0 ? d.relPre / d.invested * 100 : NaN;
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td>${d.depot}</td>` +
      `<td class="src">${sourceTag(d)}</td>` +
      `<td class="posname dotcell"><span class="dot" style="background:${sectorFill(d)}"></span>${d.label}</td>` +
      `<td>${fmtMoney2(d.invested)}</td>` +
      `<td class="${Number.isFinite(ret) ? (ret >= 0 ? 'pos' : 'neg') : ''}">${Number.isFinite(ret) ? fmtPct(ret) : '–'}</td>` +
      `<td class="${d.relPre >= 0 ? 'realized' : 'neg'}">${fmtMoney2(d.relPre)}</td>` +
      `<td class="${Number.isFinite(d.irr) ? (d.irr >= 0 ? 'pos' : 'neg') : ''}">${Number.isFinite(d.irr) ? fmtPct(d.irr) : '–'}</td>`;
    tr.querySelector('.posname').addEventListener('click', () => openDetail(d));
    return tr;
  }), ...UNPRICED.filter(d => d.sold).map(d => {
    // no prices (price source "manual"): its booked result is shown, but counted nowhere
    const tr = document.createElement('tr');
    tr.className = 'unpriced';
    tr.title = 'No prices (price source "manual") — left out of every figure and total';
    tr.innerHTML = `<td>${d.depot}</td><td class="src">no prices</td><td class="posname">${d.label}</td>` +
      `<td>${fmtMoney2(d.invested)}</td><td>–</td><td>${fmtMoney2(d.relPre)}</td><td>–</td>`;
    tr.querySelector('.posname').addEventListener('click', () => openDetail(d));
    return tr;
  }));
  applySort('tblClosedPositions');
}

const TYPE_LABEL = { buy: 'Buy', sell: 'Sell', dividend: 'Dividend', fees_taxes: 'Fees/Taxes',
                     deposit: 'Deposit', withdrawal: 'Withdrawal', interest: 'Interest' };
// the cash bookings that are transactions in their own right — a trade's or a dividend's cash
// effect is already its own row in the list, and a tax refund is one as Fees/Taxes
const CASH_LISTED = new Set(['deposit', 'withdrawal', 'interest']);

// The "Now %" cell. The figure is what the price has done since the trade and reads the same way
// for every row; the colour is the verdict on the trade, which is the opposite reading for a sale.
// Buying is vindicated by a price that went up, selling by one that came down — so a sale showing
// +20% is red: those are shares you no longer hold and would rather have. Anything with no price
// of its own (a dividend, a fee) has nothing to compare and stays blank.
function nowCell(t) {
  const vs = tradeVsNow(t);
  if (!Number.isFinite(vs)) return '<td>–</td>';
  const ahead = t.type === 'sell' ? -vs : vs;
  const verdict = t.type === 'sell'
    ? `Price has ${vs >= 0 ? 'risen' : 'fallen'} ${Math.abs(vs).toFixed(1)}% since this sale — selling ${ahead >= 0 ? 'beat' : 'lost to'} holding on`
    : `Price is ${Math.abs(vs).toFixed(1)}% ${vs >= 0 ? 'above' : 'below'} what this buy paid`;
  return `<td class="${ahead >= 0 ? 'pos' : 'neg'}" title="${verdict}">${fmtPct(vs)}</td>`;
}
// Built against the raw trade log, which never changes after load() — so an as-of pick and the
// MODE toggle have nothing to keep in sync here, and the table is drawn once. "Show €" is the
// one exception: it decides whether the amounts are masked, so it is what the guard tracks.
let TRADES_DRAWN_FOR = null;
// "Show deleted": the imported rows deleted on the page (api/deleted), fetched each time the box
// is ticked or the list redrawn with it ticked — listed, struck through, never counted
let DELETED_TX = [];
async function loadDeletedTx() {
  const box = document.getElementById('txShowDeleted'), msg = document.getElementById('txDeletedMsg');
  DELETED_TX = [];
  msg.textContent = '';
  if (box.checked) {
    const text = await get(`api/deleted?portfolio=${encodeURIComponent(PORTFOLIO)}`);
    DELETED_TX = text ? parseCSV(text) : [];
    msg.textContent = text ? `${DELETED_TX.length} deleted` : 'could not load the deleted rows';
  }
  TRADES_DRAWN_FOR = null;
  if (VIEW === 'trades') renderTrades();
}
document.getElementById('txShowDeleted').addEventListener('change', loadDeletedTx);
function renderTrades() {
  const drawKey = `${SHOW_MONEY}|${DELETED_TX.length}`;
  if (TRADES_DRAWN_FOR === drawKey) return;
  TRADES_DRAWN_FOR = drawKey;
  // money in, out and interest are listed among the trades, shaped like an activity row
  const cashRows = CASH.filter(c => CASH_LISTED.has(c.kind)).map(c => ({
    depot: c.depot, name: '', type: c.kind, datetime: c.datetime, shares: '', price: '',
    amount: c.amount, amountNet: c.amount, fee: 0, tax: 0, transactionId: c.transactionId,
    verified: c.verified, cash: true }));
  const gone = DELETED_TX.map(t => ({ ...t, deleted: true }));
  const rows = [...TRADES, ...cashRows, ...gone].sort((a, b) => a.datetime < b.datetime ? 1 : -1);   // newest first
  const feesTotal = TRADES.reduce((t, r) => t + num(r.fee), 0);
  document.getElementById('tradesHead').textContent =
    `${TRADES.length} Trades (${fmtMoney(feesTotal)} Fees)` +
    (cashRows.length ? ` · ${cashRows.length} cash bookings` : '');
  // a manual portfolio's rows each name the ledger row they came from, and can be edited by it;
  // each says whether it is verified — only a pasted CSV row not yet accepted is not ("0")
  const deletable = PORTFOLIO_TYPE === 'normal';
  document.getElementById('txDelHead').hidden = !deletable;
  const isNew = t => t.verified === '0';
  const fresh = rows.filter(isNew).length;
  // the Verified column only while there is something to verify — every row is ✓ otherwise
  const showVer = deletable && fresh > 0;
  document.getElementById('txVerHead').hidden = !showVer;
  document.getElementById('txVerFoot').hidden = !showVer;
  document.getElementById('csvPending').hidden = !(deletable && fresh);
  document.getElementById('csvPendingText').textContent =
    `${fresh} new transaction${fresh === 1 ? '' : 's'}, not yet verified`;
  const tb = document.querySelector('#tblTrades tbody');
  tb.replaceChildren(...rows.map(t => {
    const tr = document.createElement('tr');
    const cls = t.type === 'sell' ? 'pos' : t.type === 'dividend' || t.type === 'interest' ? 'income' : '';
    tr.innerHTML =
      `<td>${t.datetime.slice(0, 10)}</td><td>${t.depot}</td>` +
      // the short name the Positions tab uses; the full one (registry or export) on hover
      (t.cash || (t.deleted && CASH_LISTED.has(t.type)) ? '<td><span class="muted">cash</span></td>'
              : `<td title="${String(t.name).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">${displayName(t)}</td>`) +
      `<td>${TYPE_LABEL[t.type] || t.type}</td>` +
      `<td>${num(t.shares) ? num(t.shares).toLocaleString('de-DE') : '–'}</td>` +
      `<td>${num(t.price) ? fmtMoney2(num(t.price)) : '–'}</td>` +
      (t.deleted ? '<td>–</td>' : nowCell(t)) +
      `<td class="${cls}">${fmtMoney2(num(t.amount))}</td>` +
      `<td class="${cls}">${fmtMoney2(num(t.amountNet))}</td>` +
      `<td>${num(t.fee) > 0.005 ? fmtMoney2(num(t.fee)) : '–'}</td>` +
      `<td>${num(t.tax) > 0.005 ? fmtMoney2(num(t.tax)) : '–'}</td>`;
    if (t.deleted) {
      tr.className = 'deleted';
      tr.title = 'Deleted — kept so a re-import skips it; counted in nothing';
    }
    if (deletable) {
      tr.classList.toggle('unverified', isNew(t));
      if (showVer) tr.insertAdjacentHTML('beforeend', isNew(t) ? '<td class="txver new">new</td>' : '<td class="txver">✓</td>');
      const td = document.createElement('td');
      td.className = 'txdel';
      if (t.deleted) {
        // counted again, or removed for good — so a re-import of its export brings it in anew
        const id = encodeURIComponent(t.transactionId);
        const btn = (label, act, ask) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'dt-addsel' + (act === 'purge' ? ' txdanger' : '');
          b.textContent = label;
          b.addEventListener('click', () => {
            if (!ask || confirm(ask)) postManualTx(`&${act}=${id}`, null);
          });
          return b;
        };
        td.append(btn('Restore', 'restore'),
                  btn('Purge', 'purge', 'Purge this transaction for good? A later import of an export ' +
                      'that holds it brings it in again, as a new transaction.'));
      } else if (t.transactionId) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dt-addsel';
        btn.textContent = 'Edit';
        btn.addEventListener('click', () => openTxEditor(tr, t));
        td.appendChild(btn);
      }
      tr.appendChild(td);
    }
    return tr;
  }));
  applySort('tblTrades');
}

// The portfolio's watchlist: registry instruments it tracks with no matching holding, open or
// closed — the point of a row here with nothing to trade against it (see watchedInstruments).
let WATCH_DRAWN_FOR = null;
function renderWatch() {
  if (WATCH_DRAWN_FOR === SHOW_MONEY) return;
  WATCH_DRAWN_FOR = SHOW_MONEY;
  const rows = watchedInstruments()
    .sort((a, b) => (a.display || a.name).localeCompare(b.display || b.name));
  document.getElementById('watchHead').textContent =
    `${rows.length} tracked, never held`;
  document.getElementById('watchDelHead').hidden = !WATCH_EDIT;
  document.getElementById('watchAddRow').hidden = !WATCH_EDIT;
  if (WATCH_EDIT) fillWatchPicker(rows);
  const tb = document.querySelector('#tblWatch tbody');
  tb.replaceChildren(...rows.map(inst => {
    // enough of a position-shaped object for openDetail()/sourceTag() to work on: no trades will
    // ever match tradeKey(d), so the value bar is correctly all-zero rather than wrong
    const d = { identifier: inst.id, name: inst.name, label: inst.display || inst.name,
               depot: 'Watchlist' };
    const close = PRICES.get(inst.id), live = LIVE.get(inst.id);
    const last = live && (!close || live.asof >= close.asof) ? live : close;
    const tr = document.createElement('tr');
    tr.style.cursor = 'pointer';
    tr.addEventListener('click', () => openDetail(d));
    tr.innerHTML =
      `<td class="src">${sourceTag(d)}</td>` +
      `<td class="dotcell"><span class="dot" style="background:${sectorFill(d)}"></span>${d.label}</td>` +
      `<td>${inst.sector || '–'}</td>` +
      `<td>${last ? fmtMoney2(last.price) : '–'}</td>`;
    if (WATCH_EDIT) {
      const td = Object.assign(document.createElement('td'), { className: 'txdel' });
      const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'dt-addsel',
                                                                    textContent: 'Remove' });
      btn.addEventListener('click', e => { e.stopPropagation(); postWatch({ remove: inst.id }); });
      td.appendChild(btn);
      tr.appendChild(td);
    }
    return tr;
  }));
  applySort('tblWatch');
}

// Adding to and removing from the watchlist — the portfolio's own users only (WATCH_EDIT, set with
// its type): server.py's /watchlist changes the portfolio's `watchlist` setting, and a reload back
// onto this tab shows it with its prices. The picker offers what is registered, has prices and is
// neither held nor watched yet, after "+ New instrument…", which registers one first (the same
// dialog as the Transactions tab's) and then adds it.
let WATCH_EDIT = false;
function fillWatchPicker(watched) {
  const held = new Set([...ITEMS, ...CLOSED, ...UNPRICED].map(d => d.identifier));
  const skip = new Set(watched.map(i => i.id));
  const none = Object.assign(document.createElement('option'), { value: '', textContent: 'Choose instrument…' });
  none.disabled = none.selected = true;
  const add = Object.assign(document.createElement('option'), { value: NEW_INSTRUMENT, textContent: '+ New instrument…' });
  document.getElementById('watchIsin').replaceChildren(none, add, ...[...new Set(INSTRUMENTS.values())]
    .filter(inst => (SOURCES.get(inst.id) || {}).symbol && !held.has(inst.id) && !skip.has(inst.id))
    .sort((a, b) => (a.display || a.name).localeCompare(b.display || b.name)).map(txOption));
}
async function postWatch(change) {
  const msg = document.getElementById('watchMsg');
  msg.textContent = '';
  try {
    const r = await fetch(`watchlist?portfolio=${encodeURIComponent(PORTFOLIO)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
    if (!r.ok) throw new Error(routeFailure(r));
    reloadOnTransactions('watch');
  } catch (err) {
    msg.textContent = `Not changed: ${err.message}`;
  }
}
document.getElementById('watchAddForm').addEventListener('submit', e => {
  e.preventDefault();
  const isin = document.getElementById('watchIsin').value;
  if (isin && isin !== NEW_INSTRUMENT) postWatch({ add: isin });
});
document.getElementById('watchIsin').addEventListener('change', e => {
  if (e.target.value !== NEW_INSTRUMENT) return;
  INST_FOR = 'watch';
  openInstrumentDialog();
});

// The stat-tile row + per-depot breakdown, split out of renderMeta so an as-of pick can
// refresh just this part with reconstructed figures without touching the (always-live) table.
// `opts.realizedTotal`, when given, replaces the live rel/relPre sum for the "Realised pre-tax"
// tile — as-of items carry no relPre of their own, that figure comes from computeAsOfRealized.
function renderHeaderTotals(items, closed = [], opts = {}) {
  document.getElementById('kCur').textContent = curLabel();
  document.getElementById('kPur').textContent = purLabel(false);
  document.getElementById('kGain').textContent = gainLabel();
  // the label stays short; what it covers — pre-tax, closed positions too, and on a range only the
  // sales booked inside it — is the tile's hover popup (attachRelTip)
  document.getElementById('kRel').textContent = 'Realized';
  attachRelTip(rangeFrom()
    ? 'pre-tax, including closed positions — only sales booked within the range'
    : 'pre-tax, including closed positions');
  const all = totals(items);
  // cash is its own tile, counted into no other figure — this one included (see cashBalance)
  const cash = cashBalance(rangeAt());
  document.getElementById('tCur').textContent = fmtMoney2(all.cur);
  // On a range the left tile reads "Value on <start>", and that is what it shows: the investments
  // actually held that day, at that day's prices (refreshHeader's own start-date snapshot). The
  // range's gain is still measured from its baseline — that value plus the cost of everything
  // bought since, all.pur here — which the Unrealised gain tile's popup states.
  const startValue = MODE !== 'rel' && rangeFrom() && Number.isFinite(opts.startValue) ? opts.startValue : null;
  // under each "Value on" figure, small: the same value with that day's cash added. Invested only
  // carries one when a range has made it a value on the start date — added to a cost it would
  // mean nothing. The line has no label; its title (the browser's own tooltip) says what it is.
  const withCash = (id, show, value, date) => {
    const el = document.getElementById(id);
    el.hidden = !show;
    if (!show) return;
    el.textContent = fmtMoney2(value);
    el.title = date ? `Value on ${deDate(date)} incl. cash` : 'Current value incl. cash';
  };
  withCash('tCurCash', CASH.length > 0, all.cur + cash, rangeAt());
  withCash('tPurCash', CASH.length > 0 && startValue != null,
           (startValue ?? 0) + cashBalance(rangeFrom()), rangeFrom());
  const cashTile = document.getElementById('tileCash');
  cashTile.hidden = !CASH.length;
  if (CASH.length) {
    document.getElementById('kCash').textContent = rangeAt() ? `Cash on ${deDate(rangeAt())}` : 'Cash';
    const cEl = document.getElementById('tCash');
    cEl.textContent = fmtMoney2(cash);
    cEl.className = 'v' + (cash < 0 ? ' neg' : '');
    attachCashTip();
  }
  document.getElementById('tPur').textContent = fmtMoney2(startValue ?? all.pur);
  attachGainTip(all, startValue != null);
  const gEl = document.getElementById('tGain');
  gEl.textContent = fmtMoney2(all.gain) + (all.pur > 0 ? ' (' + fmtPct(all.gain / all.pur * 100) + ')' : '');
  gEl.className = 'v ' + (all.gain >= 0 ? 'pos' : 'neg');
  const rel = Number.isFinite(opts.realizedTotal)
    ? opts.realizedTotal
    : all.rel + closed.reduce((t, d) => t + (d.relPre ?? d.rel), 0);
  const rEl = document.getElementById('tRel');
  rEl.textContent = fmtMoney2(rel);
  rEl.className = 'v ' + (rel >= 0 ? 'realized' : 'neg');
  document.getElementById('tN').textContent = items.length;

  // freshness always comes from the live data, never from an as-of pick's synthetic date
  const asOf = ITEMS.reduce((t, d) => d.lastPriceDate > t ? d.lastPriceDate : t, '');
  const toggle = document.createElement('label');
  toggle.className = 'modeswitch';
  toggle.title = `Show ${ccySymbol()} amounts vs. % only`;
  toggle.innerHTML = `<input type="checkbox" id="showMoney"${SHOW_MONEY ? ' checked' : ''}><span>${ccySymbol()}</span>`;
  toggle.querySelector('input').addEventListener('change', e => {
    SHOW_MONEY = e.target.checked;
    redrawEverything();
  });
  attachCurTip(items);
  attachPurTip(all);
  document.getElementById('showEuroSlot').replaceChildren(toggle);

  // Only ever the freshness of the data — which range is on screen is the chart bar's own two
  // date fields and the note under the map to say, and saying it a third time up here left the
  // one fact this line exists for competing for the space.
  //
  // asOf itself is a trading date, not a fetch time — a stored close only ever carries a date, so
  // there is no real hour:minute in it, and printing one anyway would just be that date's UTC
  // midnight read back in the browser's own timezone (00:00 UTC lands at 02:00 in Germany's
  // summer offset, for instance — a made-up time, not a real one). A real time only exists when
  // the Update button's own click handler recorded one, and only means anything here if it's
  // for the same trading day this stamp is about — a leftover click from an older refresh, under
  // data since updated some other way (a terminal run), would otherwise print a real-looking time
  // next to the wrong day.
  let stampText = deDate(asOf);
  try {
    const savedFetch = localStorage.getItem(LAST_FETCH_KEY);
    if (savedFetch && savedFetch.slice(0, 10) === asOf) stampText = deDateTime(savedFetch);
  } catch { /* private browsing, storage disabled — falls back to the date alone */ }
  document.getElementById('dataStamp').textContent =
    asOf ? `Last update:\n${stampText}` : '';
}

// The per-depot breakdown, now a hover popup over the Current value tile instead of its own
// always-visible row — reuses the same #tip element and placeTip() the map/bar tooltips use.
// Reassigning .onpointer* (rather than addEventListener) is deliberate: this tile is a static
// DOM node re-rendered against fresh `items` on every header refresh, so a plain addEventListener
// would stack a new listener — closing over stale `items` — on every as-of pick.
// The Invested tile explains itself on hover: the tile is the cost basis of what is held now, and
// the money actually put in to get there is a different, smaller number once anything has been sold
// at a profit and the proceeds redeployed. Cost is that money; Gain is what the tile has grown by
// beyond it, which is realised profit still at work.
//
// Only where the tile really is showing invested capital. In "vs. World" mode it holds the
// benchmark counterfactual, and on a range pick a market value on the start date — differencing
// either against a lifetime cash total would produce a figure that means nothing, so the popup
// says what the tile is instead of inventing one.
function attachPurTip(all) {
  const tile = document.getElementById('tilePur');
  const tip = document.getElementById('curTip');
  const wrapEl = document.getElementById('totalsCard');
  tile.onpointerenter = e => {
    // Cost is bounded to whatever date the tiles are showing, so that on a past pick it is the
    // money put in *by then* rather than by today — otherwise the value would be historic and the
    // capital current, and Total Gain would count contributions the snapshot never held.
    const end = rangeAt();
    const cost = netCapital(end ? CALC_TRADES.filter(t => t.datetime.slice(0, 10) <= end) : CALC_TRADES);
    // Invested only means invested in plain mode; the portfolio's value is what it is either way,
    // so Total Gain survives a mode the middle two rows cannot.
    const plain = MODE !== 'rel' && !rangeFrom();
    const gain = all.pur - cost, total = all.cur - cost;
    const pct = (v) => cost > 0 ? fmtPct(v / cost * 100) : '–';
    tip.innerHTML = `<div class="t">Invested vs. money put in</div>` +
      tipRow('Cost', fmtMoney2(cost)) +
      (plain
        ? tipRow('Invested', fmtMoney2(all.pur)) +
          tipRow('Gain', fmtMoney2(gain), posNeg(gain)) +
          tipRow('% Gain', pct(gain), posNeg(gain))
        : '') +
      tipRow('Total Gain', fmtMoney2(total), posNeg(total)) +
      tipRow('% Total Gain', pct(total), posNeg(total)) +
      `<div class="full">Cost is everything paid in less everything taken back out. ` +
      (plain
        ? `Invested is the cost basis of what is held now — bigger by whatever realised profit has ` +
          `been put back to work. `
        : `The tile itself is showing “${purLabel(false)}”, not invested capital, so it is left out ` +
          `of the comparison. `) +
      `Total Gain is the whole portfolio measured against that money.</div>`;
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  tile.onpointermove = e => placeTip(tip, wrapEl, e);
  tile.onpointerleave = () => tip.classList.remove('on');
}

function attachCurTip(items) {
  const tile = document.getElementById('tileCur');
  // its own tip node, a child of totalsCard — #tip lives inside .chartwrap instead, so
  // placeTip()'s math (relative to totalsCard) and the browser's actual containing block
  // (whichever positioned ancestor #tip is really inside) would disagree and the popup would
  // land wherever chartwrap happens to sit on the page, not near the cursor
  const tip = document.getElementById('curTip');
  const wrapEl = document.getElementById('totalsCard');
  // each depot's investments, with their own gain — cash is the Cash tile's, not this one's
  const rows = DEPOTS.map(p => totals(items.filter(d => d.depot === p.name)))
    .map((s, i) => ({ name: DEPOTS[i].name, cur: s.cur, gain: s.gain, pur: s.pur }));
  tile.onpointerenter = e => {
    tip.innerHTML = `<div class="t">${curLabel()} by depot</div>` +
      rows.map(r => `<div class="r"><span>${r.name}</span>` +
        `<b class="${r.gain >= 0 ? 'pos' : 'neg'}">${fmtMoney(r.cur)}` +
        `${r.pur > 0 ? ' · ' + fmtPct(r.gain / r.pur * 100) : ''}</b></div>`).join('');
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  tile.onpointermove = e => placeTip(tip, wrapEl, e);
  tile.onpointerleave = () => tip.classList.remove('on');
}

// The Unrealised gain tile says what it is measured against. On a range that is the baseline —
// the start date's holdings at their value then, plus the cost of everything bought since — which
// is neither tile beside it, so the popup names the figure.
function attachGainTip(all, range) {
  const tile = document.getElementById('tileGain');
  const tip = document.getElementById('curTip');
  const wrapEl = document.getElementById('totalsCard');
  tile.onpointerenter = e => {
    tip.innerHTML = `<div class="t">${gainLabel()}</div>` +
      tipRow('Measured against', fmtMoney2(all.pur)) +
      `<div class="full">${range
        ? `The holdings of ${deDate(rangeFrom())} at that day's value, plus what everything bought ` +
          `since cost — so a purchase in the range is not counted as gain.`
        : MODE === 'rel' ? `The same money put into ${BENCH_LABEL} instead.`
        : 'What the positions held now cost.'}</div>`;
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  tile.onpointermove = e => placeTip(tip, wrapEl, e);
  tile.onpointerleave = () => tip.classList.remove('on');
}

// The Realized tile says what it counts on hover, rather than in a label too long for the tile.
function attachRelTip(text) {
  const tile = document.getElementById('tileRel');
  const tip = document.getElementById('curTip');
  const wrapEl = document.getElementById('totalsCard');
  tile.onpointerenter = e => {
    tip.innerHTML = `<div class="t">Realized</div><div class="r"><span>${text}</span></div>`;
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  tile.onpointermove = e => placeTip(tip, wrapEl, e);
  tile.onpointerleave = () => tip.classList.remove('on');
}

// The Cash tile's breakdown, per depot: the balance, and what moved it from outside — money in,
// money out, interest. Up to the date the tiles show, the same as the balance itself.
function attachCashTip() {
  const tile = document.getElementById('tileCash');
  const tip = document.getElementById('curTip');
  const wrapEl = document.getElementById('totalsCard');
  const rows = cashSummary(rangeAt());
  tile.onpointerenter = e => {
    tip.innerHTML = `<div class="t">Cash${rangeAt() ? ' on ' + deDate(rangeAt()) : ''} — not counted as invested, nor in any gain</div>` +
      rows.map(r => `<div class="r"><span><b>${r.depot}</b></span><b class="${r.balance < 0 ? 'neg' : ''}">${fmtMoney(r.balance)}</b></div>` +
        `<div class="r"><span>in</span><b>${fmtMoney(r.in)}</b></div>` +
        `<div class="r"><span>out</span><b>${fmtMoney(r.out)}</b></div>` +
        (r.interest ? `<div class="r"><span>interest</span><b class="income">${fmtMoney(r.interest)}</b></div>` : '')).join('');
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  tile.onpointermove = e => placeTip(tip, wrapEl, e);
  tile.onpointerleave = () => tip.classList.remove('on');
}

// Every figure on the page, redrawn. show() alone is not enough: it only touches the view that
// is currently on screen, while the two tables are drawn once and left alone (their numbers
// depend on neither the view nor the as-of date). A change that reaches all of them — flipping
// "Show €" or the vs.-World mode — has to come through here or the hidden frames keep showing
// the old formatting until something else happens to rebuild them.
function redrawEverything() {
  TRADES_DRAWN_FOR = null;
  WATCH_DRAWN_FOR = null;
  renderMeta(ITEMS, CLOSED);
  show(VIEW);
}

// Picks live vs. as-of totals for the header tiles and the realised bar together, so the two
// never disagree about which dates they're showing. A start date on its own is enough to take
// this path: "since March" still needs the whole reconstruction even though the end is today.
// Every view the range applies to (isChartView: map, pie, chart, positions) shows the range's tiles,
// since their labels already follow the range ("Value on <start>", "Gain since …") — live figures
// under those labels were the live Invested under "Value on <start>". The positions table's own
// Current value/Purchase value columns still stay live (see renderMeta); only the tiles follow.
const headerRanged = () => !!(AS_OF || AS_FROM) && isChartView();
async function refreshHeader() {
  if (headerRanged()) {
    const to = AS_OF || TODAY;
    // the start date on its own as well: the range's own snapshot re-bases every position onto
    // its start (what the gain is measured from), which is not what was actually held that day
    const [snap, real, start] = await Promise.all([computeAsOf(to, AS_FROM), computeAsOfRealized(to, AS_FROM),
                                                   AS_FROM ? computeAsOf(AS_FROM) : null]);
    renderHeaderTotals(snap.items, [], { realizedTotal: real.realizedTotal,
                                         startValue: start ? start.asOfTotal : NaN });
    renderClosed({ open: real.open, closed: real.closed, divTotal: real.divTotal,
                   divRows: real.divRows, taxTotal: real.taxTotal, taxSplit: real.taxSplit });
  } else {
    renderHeaderTotals(ITEMS, CLOSED);
    renderClosed();
  }
}

/* ---------- map (treemap) ---------- */
const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
};
// three stops per direction: the tile body walks zero → mid, the bar at its foot mid → full
const MAP_STOPS = {
  light: {
    zero: [201, 200, 193],
    up:   { mid: [111, 191, 135], full: [ 16, 102,  45] },
    down: { mid: [217, 141, 140], full: [161,  31,  31] },
  },
  dark: {
    zero: [74, 73, 68],
    up:   { mid: [ 43, 122,  65], full: [ 70, 192, 106] },
    down: { mid: [163,  80,  80], full: [224, 103, 103] },
  },
};
// gradeColor runs once per tile, per foot bar and 21 times for the legend ramp; re-reading the
// media query each time was the bulk of that work. show() clears this so a theme flip re-reads.
let STOPS = null;
const mapStops = () => STOPS || (STOPS = MAP_STOPS[isDark() ? 'dark' : 'light']);
const rgb = a => `rgb(${a.map(Math.round).join(',')})`;
const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

// one grade for both layers: the tile body takes the total return, the bar the annualised one,
// so a position whose IRR trails its total return gets a lighter bar than its body.
const GRADE_UP = 300;      // % where the ramp saturates on the way up
const GRADE_DOWN = 100;    // …and down, the floor a position can reach
const GRADE_HALF = 20;     // % that lands halfway up the unnormalised curve — sets the bend

// Saturating (hyperbolic) grade: t ∝ v / (v + GRADE_HALF), normalised so the cap lands on 1.
// It spends its contrast where the returns actually live: 10% → 20% moves the colour as far
// as 50% → 150% does, instead of a quarter as far like a square-root or linear ramp.
function grade(v, cap) {
  const x = Math.min(Math.abs(v), cap);
  return (x / (x + GRADE_HALF)) / (cap / (cap + GRADE_HALF));
}
function gradeColor(v) {
  const st = mapStops();
  if (!Number.isFinite(v)) return rgb(st.zero);
  const arm = v >= 0 ? st.up : st.down;
  return rgb(lerp(st.zero, arm.full, grade(v, v >= 0 ? GRADE_UP : GRADE_DOWN)));
}
// d.irr can come back NaN from a short as-of window (see asOfIrr/xirr): annualizing even a modest
// multi-day move compounds it into a rate past xirr's own +10000%/-99.99% search bounds, so no
// root brackets and it gives up. Falling back to the tile's own d.ret there — as this used to —
// picked the one value guaranteed to paint the bar the same colour as the tile behind it (the base
// fill is gradeColor(d.ret) too, see the maprect fill above), making the box invisible exactly for
// the positions whose short-range move was extreme enough to break the solver in the first place.
// GRADE_UP/-GRADE_DOWN instead, not ±Infinity: gradeColor's own !Number.isFinite guard (above)
// treats Infinity the same as NaN — "no data", the neutral zero colour — so it has to be a real
// number. Handing it the cap directly clamps grade() to exactly 1 either way, landing at the top
// of the ramp, sign matching the move.
const barColor = d => MODE === 'rel'
  ? gradeColor(d.ret)
  : gradeColor(Number.isFinite(d.irr) ? d.irr : (d.ret >= 0 ? GRADE_UP : -GRADE_DOWN));

// the bar is the result measured against the tile it sits in — the current value.
// +100% return → half the tile; −50% return → the loss equals the current value, so the whole tile.
function barShare(d) {
  if (d.state === 'flat' || d.cur <= 0) return 0;
  return Math.min(1, Math.abs(d.gain) / d.cur);
}
const luminance = rgb => {
  const parts = String(rgb).match(/\d+/g);
  if (!parts || parts.length < 3) return 0.5;        // a token colour, not an rgb() string
  const [r, g, b] = parts.map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

// The map's sector: from the registry's own sector column (ISIN → sector). Anything the file
// doesn't cover — a new position, before it's been triaged — falls to "Other" rather than
// breaking the grouping.
const sectorOf = d => SECTORS.get(d.identifier) || 'Other';

// Fixed order so a sector's colour and position among its peers stay put across sessions — only
// the sectors that actually appear are drawn, but their relative order never depends on which
// ones happen to be present today. Anything not listed here (a sector added to the CSV later)
// still gets a colour, just hashed rather than hand-picked.
// "Cash" here is a *sector*, not the asset type that was removed — the bucket for holdings kept
// as cash equivalents rather than for a bank balance. New sectors are appended, never inserted —
// that keeps every earlier sector's golden-angle hue exactly where it was.
const SECTOR_ORDER = ['Optical', 'Hyperscaler', 'Semiconductors', 'Cybersecurity', 'AI Supply',
  'Other', 'Cash', 'Diverse'];
// A few sectors want a specific hue instead of whatever the golden-angle spacing lands on.
// Hyperscaler doesn't get one of its own at all — it borrows AI Supply's outright, since it is
// meant to read as a shade of it rather than a different colour (see sectorFill/sectorTint below).
const SECTOR_HUE = { Optical: 30, Other: 210, Diverse: 240 };
// A hand- or picker-assigned override, keyed by sector name — loaded by loadSectorColors (from
// localStorage, or the registry's sector colours the first time a browser has none) and added to by
// pickSectorColor. Takes over both hue and saturation for a sector the moment it has an entry —
// SECTOR_HUE/SECTOR_TINT below are only the built-in fallback for a sector nobody has picked a
// colour for yet.
let SECTOR_COLOR_OVERRIDE = new Map();
function sectorHue(name) {
  const ov = SECTOR_COLOR_OVERRIDE.get(name);
  if (ov) return ov.hue;
  if (name === 'Hyperscaler') return sectorHue('AI Supply');
  if (SECTOR_HUE[name] != null) return SECTOR_HUE[name];
  const i = SECTOR_ORDER.indexOf(name);
  if (i >= 0) return (i * 137.508) % 360;                 // golden-angle spacing, well separated
  let h = 0;
  for (let i2 = 0; i2 < name.length; i2++) h = (h * 31 + name.charCodeAt(i2)) >>> 0;
  return h % 360;
}
function sectorRank(name) {
  const i = SECTOR_ORDER.indexOf(name);
  return i >= 0 ? i : SECTOR_ORDER.length + name.charCodeAt(0);
}
// Saturation/lightness nudges away from the shared ramp, for the same few sectors that want to
// look different rather than merely differently-hued: Other desaturates toward grey; Hyperscaler
// only darkens (its hue already came from AI Supply above). Diverse takes its hue (SECTOR_HUE,
// above) but otherwise the same pastel base as every other sector — no tint entry needed for it.
// `sat`/`lit` are flat overrides (in percentage points), `satDelta`/`litDelta` are relative to
// whatever base the caller is using — the pie's theme-aware --core-s/--core-l tokens, or the
// map's fixed 55%/55% tile tint.
const SECTOR_TINT = {
  Other:       { satDelta: -25 },
  Hyperscaler: { litDelta: -15 },
};
const tintPct = (tint, key, deltaKey, base) => {
  if (tint[key] != null) return `${tint[key]}%`;
  const d = tint[deltaKey];
  return d != null ? `calc(${base} ${d < 0 ? '-' : '+'} ${Math.abs(d)}%)` : base;
};
// Every place on the page that wants a sector's colour — the pie's wedges, its legend, and the
// dot beside a position's name in the positions/closed/watch tables — goes through this one
// function, so a sector never reads two different shades of itself. A picked override fixes
// saturation outright (its own number, not a token) but still leaves lightness to the caller's
// base — the picker only ever varies hue and saturation, see openColorPicker.
function sectorHsl(name) {
  const ov = SECTOR_COLOR_OVERRIDE.get(name);
  if (ov) return `hsl(${ov.hue.toFixed(1)}deg ${ov.sat}% var(--core-l))`;
  const tint = SECTOR_TINT[name] || {};
  return `hsl(${sectorHue(name).toFixed(1)}deg ` +
    `${tintPct(tint, 'sat', 'satDelta', 'var(--core-s)')} ${tintPct(tint, 'lit', 'litDelta', 'var(--core-l)')})`;
}
const sectorFill = d => sectorHsl(sectorOf(d));

// squarified treemap: lay `vals` (descending) into rect {x,y,w,h}
function squarify(vals, rect) {
  const out = [];
  let { x, y, w, h } = rect;
  let rest = vals.slice();
  const sum = a => a.reduce((t, v) => t + v.value, 0);
  const worst = (row, len, scale) => {
    const s = sum(row) * scale;
    if (!s || !len) return Infinity;
    const mx = Math.max(...row.map(v => v.value)) * scale;
    const mn = Math.min(...row.map(v => v.value)) * scale;
    return Math.max(len * len * mx / (s * s), (s * s) / (len * len * mn));
  };
  while (rest.length) {
    const vertical = w >= h;
    const len = vertical ? h : w;
    const total = sum(rest);
    const scale = (w * h) / (total || 1);
    const row = [];
    while (rest.length) {
      const next = [...row, rest[0]];
      if (row.length && worst(next, len, scale) > worst(row, len, scale)) break;
      row.push(rest.shift());
    }
    const rowSum = sum(row) * scale;
    const thick = rowSum / (len || 1);
    let off = 0;
    row.forEach(v => {
      const side = (v.value * scale) / (thick || 1);
      out.push(vertical
        ? { item: v.item, x, y: y + off, w: thick, h: side }
        : { item: v.item, x: x + off, y, w: side, h: thick });
      off += side;
    });
    if (vertical) { x += thick; w -= thick; } else { y += thick; h -= thick; }
  }
  return out;
}

// Every tile pays for chrome out of its own area: the 1-unit gap that separates it from its
// neighbour. That toll is a fixed number of viewBox units per tile, not a share of it, so it
// falls hardest on the smallest — which breaks the one rule this page has if left unpaid.
// Measured against the real portfolio before this compensated for it, tiles ran from 46% to
// 104% of the area their value called for, and a position in a small sector could gain 10%
// while its tile barely moved.
//
// So the layout pays the toll from a separate pocket: lay out, measure what each tile will
// actually lose to chrome, hand it that much room on top of its value, and lay out again.
// `overhead` reports the units one laid-out rect loses. The toll depends on a rect's perimeter,
// which stops moving as soon as the areas are close, so this reaches its fixed point in two
// passes and the third is only insurance — every tile then draws its exact share of the value.
function squarifyNet(vals, rect, overhead) {
  let laid = squarify(vals, rect);
  const total = vals.reduce((t, v) => t + v.value, 0);
  const room = rect.w * rect.h;
  if (!(total > 0) || !(room > 0)) return laid;
  for (let pass = 0; pass < 3; pass++) {
    const toll = new Map(laid.map(t => [t.item, Math.max(0, overhead(t))]));
    const spare = room - [...toll.values()].reduce((t, v) => t + v, 0);
    if (spare <= 0) break;                 // nothing left to share out; keep the plain layout
    const k = spare / total;
    // the input order is a fixed key, never value, so re-weighting never reshuffles the tiles
    laid = squarify(vals.map(v => ({ item: v.item, value: k * v.value + toll.get(v.item) })), rect);
  }
  return laid;
}

// what one position tile loses to the 1-unit gap on two of its edges, and what is left of it
const tileToll = t => t.w + t.h - 1;
const tileArea = t => Math.max(0, t.w - 1) * Math.max(0, t.h - 1);

// The area a sector rect really hands to its positions, once every tile's own gap inside it is
// paid — the sector frame itself costs nothing (no inset, no head strip: positions run flush to
// its edge). This, not the sector rect, is the figure that has to come out proportional to the
// sector's value: a short wide sector spends far more of itself on tile gaps than a square one
// does, so measuring the rect instead of the net would still leave the tiles in the flattest
// sector under their due.
function sectorNetArea(sr, members) {
  if (sr.w <= 0 || sr.h <= 0) return 0;
  return layTiles(sr, members).reduce((t, x) => t + tileArea(x), 0);
}
const LOGO_H = 12;                      // a map tile's square logo badge, viewBox units at mapScale 1
const LOGO_MIN_SCALE = 0.4;             // how far a badge may shrink to fit before it is left out
const layTiles = (inner, members) =>
  squarifyNet(members.map(d => ({ value: d.cur, item: d })), inner, tileToll);

function renderMap(items, asOf) {
  const svg = document.getElementById('pie');
  const W = 900, H = 560, PAD = 2;
  const note = document.getElementById('asOfNote');
  let mapScale = 1;                      // set below when the as-of map is shrunk; 1 otherwise

  if (asOf) {
    // No floor here: a floor would clamp every ratio below it to the same width, so two real
    // past values that both happen to sit under the floor render pixel-identical — exactly the
    // "gain doesn't move the box" bug this invariant exists to prevent. sqrt(ratio) all the way
    // down keeps distinct values visibly distinct, even when both are small.
    mapScale = Math.min(1, Math.sqrt(Math.max(0, asOf.ratio)));
    svg.style.width = (mapScale * 100) + '%';
    svg.style.setProperty('--map-scale', mapScale);
    note.hidden = false;
    note.innerHTML =
      (asOf.from ? `From <b>${asOf.from}</b> to <b>${asOf.date}</b>: ` : `As of <b>${asOf.date}</b>: `) +
      `<b>${fmtMoney2(asOf.asOfTotal)}</b>` +
      ` (${(asOf.ratio * 100).toFixed(0)}% of today's ${fmtMoney(asOf.currentTotal)}) — ` +
      `area scaled to match, since area is value throughout this page. Labels stay full size.` +
      (asOf.from
        ? ` Colour is the gain <em>over the range</em>: anything already held on ${asOf.from} counts` +
          ` from what it was worth that day, anything bought since from what it cost.`
        : '') +
      (asOf.missing.length
        ? ` ${asOf.missing.length} ${asOf.from ? 'omitted for lack of price history at one end of the range' : 'held then but omitted for lack of price history'}: ${asOf.missing.join(', ')}.`
        : '');
  } else {
    svg.style.width = '100%';
    svg.style.setProperty('--map-scale', 1);
    note.hidden = true;
  }

  const g = el('g', {});
  const nodes = nodeMap();
  items.forEach(warmSeries);                             // for the tooltip's sparkline
  const nudge = 1 / mapScale;

  // two-level treemap: sectors first, each position's own tile squarified inside its sector's
  // slice. Both levels sort by a fixed key (sector order, then label) rather than by current
  // value, so a day's price move resizes tiles without reshuffling who sits next to whom.
  const bySector = new Map();
  items.filter(d => d.cur > 0).forEach(d => {
    const s = sectorOf(d);
    (bySector.get(s) || bySector.set(s, []).get(s)).push(d);
  });
  // settle the member order here, once: sectorNetArea below lays the same tiles out to measure
  // what a sector rect is worth, and it has to reach the layout the drawing will actually use
  bySector.forEach(members => members.sort((a, b) => a.label.localeCompare(b.label)));
  const sectorNames = [...bySector.keys()].sort((a, b) => sectorRank(a) - sectorRank(b));
  const sectorRects = squarifyNet(
    sectorNames.map(s => ({ value: bySector.get(s).reduce((t, d) => t + d.cur, 0), item: s })),
    { x: PAD, y: PAD, w: W - 2 * PAD, h: H - 2 * PAD },
    sr => sr.w * sr.h - sectorNetArea(sr, bySector.get(sr.item))
  );

  // for the sector label's own hover tip, below — same #tip/placeTip the tile hover (attachTip)
  // uses, just reached directly since this isn't a per-position node attachTip's own loop covers
  const tip = document.getElementById('tip');
  const wrapEl = svg.closest('.chartwrap');
  const grandTotal = items.reduce((t, x) => t + x.cur, 0);

  // Pass 1 — every sector's background tint, drawn before any tile. Backgrounds and tiles used
  // to interleave one sector at a time, which meant a later sector's own background painted
  // right over an earlier sector's tile borders wherever the two sectors shared an edge (later
  // in document order wins the paint order) — the border "not showing" on whichever side faced
  // the next sector. Drawing every background first, then every tile in pass 2 below, means a
  // tile's own border is always the last thing painted at that edge, sector-adjacent or not.
  sectorRects.forEach(sr => {
    const hue = sectorHue(sr.item);
    // outline only, fixed white regardless of theme — never the sector's hue, so two sectors
    // sharing an edge draw the same line on top of each other and it reads as one divider, not
    // two colours meeting.
    // No half-pixel crisp-line offset here (unlike the position tiles): the svg is stretched to
    // whatever width its container gives it, so 1 viewBox unit is rarely 1 device pixel, and that
    // offset — tuned for an exact 1:1 map — only made the line's rendered weight swim between
    // roughly 1 and 3px as the window resized. A plain 2px stroke on the rect's true edges is
    // heavy enough to anti-alias consistently at any scale instead.
    //
    // *nudge, though, same as the label offsets below: an as-of pick shrinks the whole svg by
    // mapScale, and a bare stroke-width shrinks right along with it — the border on a small,
    // long-ago snapshot would visibly thin out as its value dropped, when the line is chrome, not
    // data, and should read the same width regardless of what the map happens to be showing.
    // same saturation/lightness nudges sectorFill applies for the pie, off the map's own fixed
    // 55%/55% tile base rather than the pie's theme-aware tokens — a picked override wins outright
    const ov = SECTOR_COLOR_OVERRIDE.get(sr.item);
    const tint = SECTOR_TINT[sr.item] || {};
    const sat = ov ? ov.sat : tint.sat != null ? tint.sat : tint.satDelta != null ? 55 + tint.satDelta : 55;
    const lit = tint.lit != null ? tint.lit : tint.litDelta != null ? 55 + tint.litDelta : 55;
    // fill only here — no stroke: positions run flush to the sector frame (see pass 2), so this
    // rect's own edge coincides exactly with the outermost tiles' borders, and a stroke drawn
    // now would just sit underneath theirs, invisible. The white sector outline is pass 3,
    // below, drawn after every tile so it actually lands on top where the two coincide.
    const bg = el('rect', {
      x: sr.x, y: sr.y, width: sr.w, height: sr.h,
      fill: `hsl(${hue.toFixed(1)}deg ${sat}% ${lit}% / 0.22)`,
      class: 'sectorbg',
    });
    g.appendChild(bg);
  });

  // Pass 2 — tiles and sector labels, all drawn after every background above.
  sectorRects.forEach(sr => {
    if (sr.w <= 0 || sr.h <= 0) return;

    // positions run flush to the sector frame — no inset, no head strip; the sector's own name
    // is an overlay on the top-left tile instead (below), so it never takes layout space of its own
    let firstTile = null;
    layTiles(sr, bySector.get(sr.item)).forEach((t, i) => {
      const d = t.item;
      const w = t.w, h = t.h;
      const fill = gradeColor(d.state === 'flat' ? NaN : d.ret);
      if (i === 0) firstTile = t;   // top-left tile: the sector label overlays it, below
      // fill only, no border of its own — full width/height, no half-pixel inset, so two tiles
      // meet exactly edge to edge with nothing of the sector's own background showing between
      // them. The border every tile gets is drawn once, separately, after the bar/band below —
      // see there for why.
      // The body is the whole tile and the only thing here that takes a pointer: it carries the
      // click, the pointer cursor and — through attachTip — the tooltip. Everything drawn over it
      // below opts out with pointer-events, so the hit target is the tile as you see it rather
      // than whatever fraction of it the overlays happen to leave uncovered. Those overlays are
      // still in `nodes`, because dimming a tile has to dim all of it.
      const rect = el('rect', { x: t.x, y: t.y, width: w, height: h, fill, class: 'maprect' });
      rect.addEventListener('click', () => openDetail(d));
      g.appendChild(addNode(nodes, d, rect));

      // income band at the head of the tile: dividends the held shares paid, against tile value
      if (d.divHeld > 0 && d.cur > 0 && h > 6) {
        const ih = Math.max(1.5, Math.min(h / 3, h * d.divHeld / d.cur));
        const band = el('rect', {
          x: t.x, y: t.y, width: w, height: ih, fill: 'var(--income)',
          'pointer-events': 'none',
        });
        g.appendChild(addNode(nodes, d, band));
      }

      const share = barShare(d);
      if (share > 0 && h > 4) {
        const bh = Math.max(1.5, h * share);
        const bar = el('rect', {
          x: t.x, y: t.y + (h - bh), width: w, height: bh,
          fill: barColor(d), 'pointer-events': 'none',
        });
        g.appendChild(addNode(nodes, d, bar));
      }

      // the border, drawn last (on top of the fill, income band and bar above) and unfilled, so
      // it is never the part of a tile's own bar/band that ends up painting over it — a stroke on
      // the base fill rect alone would have its bottom edge (and however much of its sides the
      // bar covers) overpainted by the bar's own solid, unstroked fill, drawn later.
      g.appendChild(addNode(nodes, d, el('rect', {
        x: t.x, y: t.y, width: w, height: h, fill: 'none',
        stroke: '#000', 'stroke-width': 0.5 * nudge, 'pointer-events': 'none',
      })));

      // where the centred name (and the % under it) sits, for the logo below to keep clear of
      let lblTop = Infinity, lblHalf = 0;
      const cx = t.x + w / 2;
      if (w > 4 && h > 7) {
        const cy = t.y + h / 2;      // centred on the whole tile, whatever the gain bar covers
        // 4.9 viewBox units/char is calibrated at mapScale 1; the label's own font-size is
        // compensated to stay a constant physical size regardless of mapScale (see .maplbl), so a
        // shrunk as-of map fits fewer characters per viewBox unit of tile width, not the same
        // count — without the factor here, labels overflowed their tiles once the map shrank.
        // Floored at 1: even a sliver of a tile still gets its first character rather than nothing.
        const chars = Math.max(1, Math.floor(w * mapScale / 4.9));
        const name = el('text', {
          x: cx, y: h > 28 ? cy - nudge : cy + 3 * nudge, 'text-anchor': 'middle',
          class: 'maplbl', 'pointer-events': 'none',
        });
        name.textContent = d.label.length > chars ? d.label.slice(0, chars) : d.label;
        g.appendChild(name);
        lblTop = (h > 28 ? cy - nudge : cy + 3 * nudge) - 7.5 * nudge;
        lblHalf = Math.max(name.textContent.length, h > 28 && d.state !== 'flat' ? 7 : 0) * 4.9 * nudge / 2;
        // 'flat' also covers the case this exists to catch: an as-of range too short for a new
        // tick to have landed (the common "1D" case before the US session opens) resolves both
        // ends to the same stale close, and ret comes out exactly 0 — not because nothing moved,
        // but because there's nothing to compare yet. Printing "+0.0%" there would read as a real
        // answer; the tooltip already treats flat the same way (see attachTip's own `d.state ===
        // 'flat' ? '' : ...`), this just matches that same convention on the tile itself.
        if (h > 28 && d.state !== 'flat') {
          const sub = el('text', {
            x: cx, y: cy + 10 * nudge, 'text-anchor': 'middle',
            class: 'maplbl mapsub', 'pointer-events': 'none',
          });
          sub.textContent = fmtPct(d.ret);
          g.appendChild(sub);
        }
      }

      // the company's logo, top right, on a white badge so any logo reads on any tile colour.
      // Constant physical size (*nudge, like the labels), the badge square. Drawn only
      // where it fits and stays clear of the centred name (above it, or right of it) and, on a
      // sector's first tile, of the sector's name in the top-left corner.
      const logo = LOGOS.get(seriesKey(d));
      if (logo) {
        // the visible part of the logo (see measureLogos), and its shape
        const c = LOGO_CROP.get(seriesKey(d)) || { x0: 0, y0: 0, x1: 1, y1: 1 };
        const pad = 1.5 * nudge, inset = 2.5 * nudge;
        // a square badge, LOGO_H high inside its padding; the logo fitted into it, centred.
        // Full size if it fits and stays clear, else shrunk in steps down to LOGO_MIN_SCALE
        const place = k => {
          const lw = k * LOGO_H * nudge, lh = lw;
          const bx = t.x + w - inset - lw - 2 * pad, by = t.y + inset, bh = lh + 2 * pad;
          const fits = bx >= t.x + inset && by + bh <= t.y + h - inset;
          const clearOfName = by + bh + nudge <= lblTop || bx >= cx + lblHalf + nudge;
          const clearOfSector = i > 0 || bx >= t.x + (4 + 2.7 * sr.item.length) * nudge;
          return fits && clearOfName && clearOfSector ? { lw, lh, bx, by } : null;
        };
        let spot = null;
        for (let k = 1; !spot && k >= LOGO_MIN_SCALE - 1e-9; k -= 0.05) spot = place(k);
        if (spot) {
          const { lw, lh, bx, by } = spot;
          g.appendChild(addNode(nodes, d, el('rect', {
            x: bx, y: by, width: lw + 2 * pad, height: lh + 2 * pad, rx: 1.5 * nudge,
            class: 'maplogobg', 'pointer-events': 'none',
          })));
          // the whole logo, in units of its own height, seen through a viewport onto its visible part
          const frame = el('svg', {
            x: bx + pad, y: by + pad, width: lw, height: lh, 'pointer-events': 'none',
            viewBox: `${c.x0 * logo.aspect} ${c.y0} ${(c.x1 - c.x0) * logo.aspect} ${c.y1 - c.y0}`,
            preserveAspectRatio: 'xMidYMid meet',
          });
          frame.appendChild(el('image', {
            href: logoUrl(seriesKey(d), logo), x: 0, y: 0, width: logo.aspect, height: 1,
            preserveAspectRatio: 'none',
          }));
          g.appendChild(addNode(nodes, d, frame));
        }
      }
    });

    // sector name, overlaid on the top-left tile after it (and everything on it) is drawn, so it
    // sits on top rather than sharing the tile's own space. Fixed white, not sectorHsl and not
    // black (the position labels' own colour, see above) — kept distinct from them at a glance.
    if (firstTile && firstTile.w > 30 && firstTile.h > 16) {
      const lbl = el('text', {
        x: firstTile.x + 4 * nudge, y: firstTile.y + 8 * nudge,
        class: 'sectorlbl', fill: '#fff',
      });
      lbl.textContent = sr.item;
      lbl.style.cursor = 'pointer';
      // stopPropagation isn't strictly needed — the label is the topmost thing painted here, so
      // it already wins the hit test over the tile's own rect underneath — but it costs nothing
      // and makes that explicit rather than relying on paint order alone.
      const members = bySector.get(sr.item);
      lbl.addEventListener('click', e => { e.stopPropagation(); openSectorDetail(sr.item, members); });
      // hover: same shape as a position's own tip (attachTip), summed across the sector instead
      // of read off one d — Share/Invested/Current value/Gain/Realised. No price history or IRR:
      // those describe one instrument's own trade history, not a basket's combined one.
      lbl.addEventListener('pointerenter', e => {
        const cur = members.reduce((t, x) => t + x.cur, 0);
        const pur = members.reduce((t, x) => t + x.pur, 0);
        const gain = cur - pur;
        const relPre = members.reduce((t, x) => t + (x.relPre ?? 0), 0);
        // what the members cost; with a range, their value at its start (pur, the rebased lots —
        // in vs.-World mode pur is the benchmark's figure instead, so that row is left out) and at
        // its end (cur); and, when the range ends before today, what the same positions are worth now
        const paid = members.reduce((t, x) => t + (x.purAbs ?? x.pur), 0);
        const from = rangeFrom(), to = rangeTo();
        const live = new Map(ITEMS.map(x => [`${x.depot}|${x.identifier}`, x.cur]));
        const now = members.reduce((t, x) => t + (live.get(`${x.depot}|${x.identifier}`) || 0), 0);
        tip.innerHTML =
          `<div class="t">${sr.item}</div>` +
          `<div class="pf">${members.length} position${members.length === 1 ? '' : 's'}</div>` +
          tipRow('Share', fmtShare(grandTotal > 0 ? cur / grandTotal : 0)) +
          tipRow('Value paid', fmtMoney2(paid)) +
          (from && MODE !== 'rel' ? tipRow(`Value on ${deDate(from)}`, fmtMoney2(pur)) : '') +
          (MODE === 'rel' ? tipRow(purLabel(true), fmtMoney2(pur)) : '') +
          tipRow(`Value on ${deDate(to)}`, fmtMoney2(cur)) +
          (to !== TODAY ? tipRow('Value now', fmtMoney2(now)) : '') +
          (Math.abs(gain) < 0.005 ? '' :
            tipRow(MODE === 'rel' ? 'Ahead by' : rangeFrom() ? 'Over the range' : 'Unrealised',
                   `${fmtMoney2(gain)} (${fmtPct(pur > 0 ? gain / pur * 100 : 0)})`, posNeg(gain))) +
          (Math.abs(relPre) > 0.005
            ? tipRow('Realised (pre-tax)', fmtMoney2(relPre), relPre >= 0 ? 'realized' : 'neg') : '');
        tip.classList.add('on');
        placeTip(tip, wrapEl, e);
      });
      lbl.addEventListener('pointermove', e => placeTip(tip, wrapEl, e));
      lbl.addEventListener('pointerleave', () => tip.classList.remove('on'));
      g.appendChild(lbl);
    }
  });

  // Pass 3 — every sector's own white outline, on top of every tile now that they're all drawn.
  // A sector's edge coincides exactly with its outermost tiles' borders (positions run flush to
  // the frame), so drawn any earlier this would just sit under those tiles' own black borders,
  // invisible — outline only (fill:none), the tint itself was already painted in pass 1.
  sectorRects.forEach(sr => {
    if (sr.w <= 0 || sr.h <= 0) return;
    g.appendChild(el('rect', {
      x: sr.x, y: sr.y, width: sr.w, height: sr.h, fill: 'none',
      stroke: '#fff', 'stroke-width': 2 * nudge, 'pointer-events': 'none',
    }));
  });

  svg.setAttribute('aria-label', 'Treemap of all positions grouped by sector, area by current value, colour by return');
  svg.replaceChildren(g);
  attachTip(items, nodes);
  legendMap();
  return nodes;
}

// paint the legend through the same curve, so the swatch shows where the contrast sits
function gradientStops() {
  const out = [];
  for (let i = 0; i <= 20; i++) {
    const pos = i / 20;
    const v = pos <= 0.5
      ? -GRADE_DOWN * (1 - pos * 2)
      : GRADE_UP * (pos - 0.5) * 2;
    out.push(`${gradeColor(v, false)} ${(pos * 100).toFixed(0)}%`);
  }
  return out.join(',');
}

// one stacked bar over every realised result in the portfolio, pre-tax. Two main blocks — gains and
// losses — each split into the positions still open and the ones closed out; tax closes the losses.
function renderClosed(over = null) {
  const wrap = document.getElementById('closedWrap');
  const svg = document.getElementById('closed');
  const has = d => Math.abs(barValue(d)) > 0.005;
  const closed = (over ? over.closed : CLOSED).filter(has);
  const open = (over ? over.open : ITEMS).filter(has);
  const divTotal = over ? over.divTotal : DIV_TOTAL;
  const taxTotal = over ? over.taxTotal : TAX_TOTAL;
  const divRows = over ? over.divRows : DIV_ROWS;
  const taxSplit = over ? over.taxSplit : TAX_SPLIT;
  const nodes = nodeMap();
  if (!closed.length && !open.length) { wrap.hidden = true; return nodes; }
  wrap.hidden = false;

  // y is the bar's own top padding, inside the svg, below the "Realized gains" header that sits
  // just above it in the HTML — trimmed from 14 so the header reads closer to what it labels. H
  // shrinks by the same amount, not just y, so the labels below the bar (unchanged relative to y)
  // keep the same margin under them they always had, instead of the removed space reappearing
  // at the bottom.
  const W = 900, H = 88, y = 6, h = 30, STRIP_Y = 3, STRIP_H = 6, DIV_Y = 8;
  const pick = (rows, sign) => rows.filter(d => Math.sign(barValue(d)) === sign)
                                   .sort((a, b) => Math.abs(barValue(b)) - Math.abs(barValue(a)));
  const divRow = divTotal > 0.005
    ? { name: 'Dividends', label: 'Dividends', depot: 'all depots', relPre: divTotal,
        isDiv: true, sold: true, flows: [] }
    : null;
  const taxRow = taxTotal > 0.005
    ? { name: 'Taxes', label: 'Taxes', depot: 'all depots', relPre: -taxTotal, isTax: true, flows: [] }
    : null;
  const sub = (label, rows) => ({ label: `${label} · ${rows.length}`, rows });

  const closedGains = pick(closed, 1);
  if (divRow) closedGains.push(divRow);              // booked like a position sold at a profit
  // "gains"/"losses" is a total-return read; in vs.-World mode the bar is grouped by alpha
  // instead (barValue() switches to d.alpha there), so the labels need to say what the split
  // actually means now — beat the benchmark or trailed it, not merely ended up positive
  const mains = [
    { label: MODE === 'rel' ? 'overperform' : 'gains', subs: [sub('open', pick(open, 1)), sub('closed', closedGains)] },
    { label: MODE === 'rel' ? 'underperform' : 'losses', subs: [
      sub('open', pick(open, -1)), sub('closed', pick(closed, -1)),
      ...(taxRow ? [{ label: 'tax', rows: [taxRow] }] : []),
    ] },
  ].map(m => ({ ...m, subs: m.subs.filter(sg => sg.rows.length) })).filter(m => m.subs.length);

  const ordered = mains.flatMap(m => m.subs.flatMap(sg => sg.rows));
  const magnitude = ordered.reduce((t, d) => t + Math.abs(barValue(d)), 0) || 1;
  // real gaps between the blocks, so the dividers read as structure rather than hairlines
  const GAP_SUB = 5, GAP_MAIN = 14;
  const subBreaks = mains.reduce((t, m) => t + m.subs.length - 1, 0);
  const mainBreaks = mains.length - 1;
  const scale = (W - subBreaks * GAP_SUB - mainBreaks * GAP_MAIN) / magnitude;

  const g = el('g', {});
  const marks = el('g', { 'pointer-events': 'none' });
  const rule = (x, y1, y2, w) => marks.appendChild(el('line',
    { x1: x, y1, x2: x, y2, stroke: 'var(--rim)', 'stroke-width': w }));

  let x = 0;
  mains.forEach((m, mi) => {
    const mx0 = x;
    m.subs.forEach((sg, si) => {
      const sx0 = x;
      sg.rows.forEach(d => {
        const w = Math.max(0.6, Math.abs(barValue(d)) * scale);
        // shade by the realised result on the money that went in, so the colour always
        // agrees with the side of the bar the segment is on
        const pct = d.invested > 0 ? barValue(d) / d.invested * 100 : (barValue(d) >= 0 ? 30 : -30);
        const fill = d.isTax ? gradeColor(-60, false)
          : d.isDiv ? 'var(--income)' : gradeColor(pct, false);
        const rect = el('rect', { x, y, width: Math.max(0, w - 0.75), height: h, fill });
        g.appendChild(addNode(nodes, d, rect));

        // what the shares did after the sale, read from your side — a rise since selling is a
        // loss to you, so the grade is inverted. Closed positions get it too, now that
        // api/latest supplies the price Parqet stopped publishing at the sale.
        if (!d.isTax && !d.isDiv && d.sinceKnown && d.grossProceeds > 0) {
          // absolute: did the price fall after the sale? benchmark: did selling and holding the
          // index beat holding on? Both are graded so that green means the sale was right.
          const pct = MODE === 'rel' && Number.isFinite(d.vsBench)
            ? -d.vsBench / d.grossProceeds * 100
            : d.since / d.grossProceeds * 100;
          const strip = el('rect', {
            x, y: y + h + STRIP_Y, width: Math.max(0, w - 0.75), height: STRIP_H,
            fill: gradeColor(MODE === 'rel' ? pct : -pct, false),
          });
          g.appendChild(addNode(nodes, d, strip));
        }
        if (w > 46) {
          const dark = luminance(fill) > 0.55;
          const chars = Math.floor(w / 4.6);
          const cx = x + w / 2 - 0.4;
          const name = el('text', { x: cx, y: y + 13, 'text-anchor': 'middle',
                                    class: 'closedlbl' + (dark ? ' dark' : '') });
          const lbl = d.label || d.name;
          name.textContent = lbl.length > chars ? lbl.slice(0, Math.max(1, chars - 1)) + '…' : lbl;
          const val = el('text', { x: cx, y: y + 24, 'text-anchor': 'middle',
                                   class: 'closedlbl' + (dark ? ' dark' : '') });
          val.textContent = fmtMoney(barValue(d));
          marks.appendChild(name); marks.appendChild(val);
        }
        x += w;
      });
      const xEnd = x;

      if (si < m.subs.length - 1) {                                       // open | closed | tax
        rule(x + GAP_SUB / 2 - 0.4, y - DIV_Y - 2, y + h + STRIP_Y + STRIP_H + 2, 1.4);
        x += GAP_SUB;
      }
      const cap = el('text', { x: (sx0 + xEnd) / 2, y: y + h + 23, 'text-anchor': 'middle', class: 'mapgrp' });
      cap.textContent = sg.label;
      marks.appendChild(cap);
    });
    const mxEnd = x;
    if (mi < mains.length - 1) {                                          // gains | losses
      rule(x + GAP_MAIN / 2 - 0.4, y - DIV_Y - 5, y + h + 44, 2.2);
      x += GAP_MAIN;
    }
    const cap = el('text', { x: (mx0 + mxEnd) / 2, y: y + h + 40, 'text-anchor': 'middle', class: 'mainlbl' });
    cap.textContent = m.label;
    marks.appendChild(cap);
  });

  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.replaceChildren(g, marks);

  const sum = (rows, sign) => rows.reduce((t, d) => t + (Math.sign(barValue(d)) === sign ? barValue(d) : 0), 0);
  const wins = sum(closed, 1) + sum(open, 1) + divTotal;
  const loss = sum(closed, -1) + sum(open, -1);
  const netEl = document.getElementById('closedNet');
  netEl.textContent = `Realized gains pre-tax ${fmtMoney(wins)} · dividends ${fmtMoney(divTotal)}` +
    ` · losses ${fmtMoney(loss)} · taxes ${fmtMoney(-taxTotal)}` +
    ` · net ${fmtMoney(wins + loss - taxTotal)}`;
  netEl.className = wins + loss - taxTotal >= 0 ? 'realized' : 'neg';

  attachTipClosed(ordered, nodes, { divTotal, divRows, taxTotal, taxSplit });
  return nodes;
}

function attachTipClosed(rows, nodes, ctx = null) {
  const divTotal = ctx ? ctx.divTotal : DIV_TOTAL;
  const divRows = ctx ? ctx.divRows : DIV_ROWS;
  const taxTotal = ctx ? ctx.taxTotal : TAX_TOTAL;
  const taxSplit = ctx ? ctx.taxSplit : TAX_SPLIT;
  const tip = document.getElementById('tip');
  const wrapEl = document.getElementById('closed').closest('.chartwrap');
  // dividends/taxes are synthetic rows (all depots, no single position behind them) — every
  // other row here is a real position, open or closed, and opens the same chart a map tile does
  const clickable = d => !d.isDiv && !d.isTax;
  rows.forEach(d => nodesOf(nodes, d).forEach(n => {
    n.style.cursor = clickable(d) ? 'pointer' : 'default';
    n.addEventListener('pointerenter', e => {
      if (d.isDiv) {
        const byName = new Map();
        divRows.forEach(r => byName.set(r.name, (byName.get(r.name) || 0) + num(r.amountNet)));
        const top = [...byName.entries()].sort((a, b) => b[1] - a[1]);
        tip.innerHTML = `<div class="t">Dividends</div>` +
          `<div class="pf">all depots · net of withholding</div>` +
          `<div class="r"><span>Total · ${divRows.length} payments</span>` +
          `<b class="income">${fmtMoney2(divTotal)}</b></div>` +
          top.slice(0, 8).map(([name, amt]) =>
            `<div class="r"><span>${NAMES.get(name) || tidyName(name)}</span>` +
            `<b class="income">${fmtMoney2(amt)}</b></div>`).join('') +
          (top.length > 8 ? `<div class="r"><span>+ ${top.length - 8} smaller</span><b></b></div>` : '');
      } else if (d.isTax) {
        tip.innerHTML = `<div class="t">Taxes</div><div class="pf">all depots</div>` +
          `<div class="r"><span>On sales</span><b class="neg">${fmtMoney2(-taxSplit.sell)}</b></div>` +
          `<div class="r"><span>On dividends</span><b class="neg">${fmtMoney2(-taxSplit.dividend)}</b></div>` +
          `<div class="r"><span>Advance lump sum</span><b class="neg">${fmtMoney2(-taxSplit.other)}</b></div>` +
          `<div class="r"><span>Total</span><b class="neg">${fmtMoney2(-taxTotal)}</b></div>`;
      } else {
        tip.innerHTML =
          tipHead(d, true) +
          `<div class="pf">${d.depot} · ${d.sold ? 'closed' : 'still open'}</div>` +
          tipSaleRows(d) +
          tipRow('Realised (pre-tax)', fmtMoney2(d.relPre), d.relPre >= 0 ? 'realized' : 'neg') +
          (Number.isFinite(d.alpha)
            ? tipRow(`beat ${BENCH_LABEL} by`, fmtMoney2(d.alpha), d.alpha >= 0 ? 'realized' : 'neg') : '') +
          (d.invested > 0
            ? tipRow(`on cost ${fmtMoney(d.invested)}`,
                     fmtPct(d.relPre / d.invested * 100), posNeg(d.relPre)) : '') +
          (d.divSold > 0 ? tipRow('Dividends (sold shares)', fmtMoney2(d.divSold), 'income') : '') +
          (d.taxSell > 0.005 ? tipRow('Tax paid', fmtMoney2(-d.taxSell), 'neg') : '') +
          tipIrrRow(d, 'Annualised') +
          tipRow('Trades', d.flows.length || d.activityCount || '–') +
          `<div class="sep">What if held${d.lastSell ? ' since ' + d.lastSell.slice(0, 10) : ''}</div>` +
          (d.sinceKnown
            ? tipRow('Until today', fmtMoney2(d.since) +
                (d.grossProceeds > 0 ? ` (${fmtPct(d.since / d.grossProceeds * 100)})` : ''),
                posNeg(d.since)) +
              (Number.isFinite(d.vsBench)
                ? tipRow('vs. World',
                    `${fmtMoney2(d.vsBench)} (${fmtPct((d.heldValue / d.benchValue - 1) * 100)})`,
                    posNeg(d.vsBench)) : '') +
              (d.split !== 1
                ? tipRow('split since sale',
                    d.split >= 1 ? `${d.split}:1` : `1:${Math.round(1 / d.split)}`, 'mut') : '')
            : tipRow('no data', '–', 'mut'));
      }
      tip.classList.add('on');
      placeTip(tip, wrapEl, e);
      rows.forEach(o => nodesOf(nodes, o).forEach(m => m.style.opacity = o === d ? 1 : 0.35));
    });
    n.addEventListener('pointermove', e => placeTip(tip, wrapEl, e));
    if (clickable(d)) n.addEventListener('click', () => openDetail(d));
    n.addEventListener('pointerleave', () => {
      tip.classList.remove('on');
      rows.forEach(o => nodesOf(nodes, o).forEach(m => m.style.opacity = 1));
    });
  }));
}

function legendMap() {
  const legend = document.getElementById('legend');
  const item = html => {
    const div = document.createElement('div'); div.className = 'item'; div.innerHTML = html; return div;
  };
  legend.replaceChildren(
    item(`<span>−${GRADE_DOWN}%</span>` +
      `<span class="swatch" style="width:150px;background:linear-gradient(90deg,${gradientStops()})"></span>` +
      `<span>+${GRADE_UP}% — one ramp: ${MODE === 'rel'
        ? `body and foot bar = performance against ${BENCH_LABEL}`
        : 'body = total return, foot bar = annualised'}</span>`),
    item(`<span class="swatch" style="background:var(--income)"></span>` +
      `<span>Gold = dividends — a band on the tile, one block in the bar</span>`),
    item(`<span>Tile area = current value · bar height = gain or loss ÷ current value</span>`),
  );
}

/* ---------- detail overlay ---------- */
// Both lines rebased to 100 at the first date shown, so shape is comparable regardless of price.
// Clicking a trade marker re-anchors the benchmark to that date instead, so the two lines meet there.

// Every open or closed position — the pool clicking the benchmark's own label can pick
// a replacement from. Deduped by identifier: the same ISIN can appear twice (open in one
// depot, closed in another — POET Technologies does), and it should only offer once.
function benchmarkCandidates() {
  const seen = new Map();
  [...ITEMS, ...CLOSED].forEach(d => {
    if (!seen.has(d.identifier)) seen.set(d.identifier, d);
  });
  // every instrument on the portfolio's watchlist gets a shot too — the same pool renderWatch()
  // lists under "Watch": comparing against a name you don't own is exactly what that tab is for
  watchedInstruments()
    .filter(inst => !seen.has(inst.id) && !seen.has(inst.isin))
    .forEach(inst => seen.set(inst.id, { identifier: inst.id, label: inst.display || inst.name }));
  return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// The one picker every clickable comparison-line label (and the compare control in the footer)
// opens: a custom floated list, not a native <select> — a native dropdown only ever paints a
// handful of rows and auto-scrolls the *page* underneath it to reveal more as you move through a
// long list, which reads as slow with dozens of candidates. Every row is a plain <div> built up
// front instead, so the whole list is on screen (or one ordinary, instant div-scroll away) the
// moment it opens. onPick(value) fires with the chosen identifier, "__reset", or "__hide" — never
// at all if the picker is dismissed by clicking elsewhere.
function openStockPicker(anchorEl, { resetLabel, showHide, showAll, currentIdentifier } = {}, onPick) {
  const candidates = benchmarkCandidates();
  const body = document.getElementById('dtBody');
  const box = anchorEl.getBoundingClientRect();

  const menu = document.createElement('div');
  menu.className = 'dtpick';
  // fixed, not absolute: a <dialog> defaults to overflow:auto, and since this popup is out of
  // flow it never grows the dialog's own fit-content box — it just gets clipped to a sliver by
  // the dialog's small scrollport, with its OWN internal scrollbar standing in for the dialog's.
  // Fixed positioning is placed against the viewport directly and isn't clipped by an ancestor's
  // overflow at all, which is the standard way a floating menu escapes a scrolling container.
  menu.style.left = Math.max(4, box.left - 100) + 'px';
  const MARGIN = 8;
  const spaceBelow = innerHeight - box.bottom - MARGIN, spaceAbove = box.top - MARGIN;
  // open on whichever side has more room, and size the list to exactly what that side has —
  // no fixed cap, so a tall window shows the whole thing and a short one still uses all it's got
  if (spaceBelow >= spaceAbove) {
    menu.style.top = (box.bottom + 4) + 'px';
    menu.style.maxHeight = Math.max(60, spaceBelow - 4) + 'px';
  } else {
    menu.style.bottom = (innerHeight - box.top + 4) + 'px';
    menu.style.maxHeight = Math.max(60, spaceAbove - 4) + 'px';
  }

  const close = () => { menu.remove(); document.removeEventListener('mousedown', onOutside, true); };
  const row = (value, text, current) => {
    const r = document.createElement('div');
    r.className = 'dtpick-opt' + (current ? ' on' : '');
    r.textContent = text;
    r.addEventListener('click', () => { close(); onPick(value); });
    return r;
  };
  const rows = [];
  if (resetLabel) rows.push(row('__reset', `${resetLabel} (reset)`, false));
  if (showHide) rows.push(row('__hide', '[hide this]', false));
  rows.push(row(PORTFOLIO_ID, '[Portfolio]', currentIdentifier === PORTFOLIO_ID));
  // only where a line is being *added*: the label pickers swap one line for another, and "all"
  // has no meaning as a replacement for a single line
  if (showAll) rows.push(row(ALL_ID, '[All]', false));
  candidates.forEach(c => rows.push(row(c.identifier, c.label, currentIdentifier === c.identifier)));
  menu.replaceChildren(...rows);
  body.appendChild(menu);

  // deferred a tick so the very click that opened this menu — still bubbling toward the document
  // — doesn't immediately close it again
  const onOutside = e => { if (!menu.contains(e.target)) close(); };
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
}

// The detail chart's timeframe buttons are the map's range picker, same windows under the same
// names, built straight off RANGE_PRESETS so the two cannot drift apart as one gains a button.
// Two differences, both inherent to a single-position chart:
//   • measured off the series' own last day rather than off today, so a listing whose prices stop
//     early still shows its last month instead of an empty window;
//   • "since buy", which only means anything when there is one position to have bought.
// drawDetail's `rows` still clamps whatever comes back to the series' first row — a window
// reaching further back than the *main* series' own data simply can't show more of that one
// line — but `from` itself is no longer clamped there, which is what lets a value further back
// than the series' own first row actually widen the shared axis for a sector/basket line (see
// drawDetail's own `isBasket` handling). That's exactly what "all" needs to mean something for a
// basket: not the sector's own first-held date (that's just its lifetime), but as far back as any
// of its members' own price history goes.
// A function, not a lookup table built up front: RANGE_PRESETS is declared with the controls far
// below, so anything evaluated here at load time would read it before it exists. Resolved per call
// instead, which costs a find over ten entries once per redraw.
function rangeStartFor(range, d, series) {
  const p = RANGE_PRESETS.find(q => q.key === range);
  if (!p) return d.firstActivity || '';               // 'buy', and anything unrecognised
  if (!p.from) return d.earliestMemberDate || series.rows[0].date;       // 'all'
  return p.from(series.rows[series.rows.length - 1].date);
}

// custom, when given, is a { from, to } drag-selected window that overrides the range buttons
// entirely — both ends explicit, unlike a button's range which always runs through to today.
// One entry per comparison line beyond the position's own — the real benchmark by default (see
// DEFAULT_EXTRAS in renderDetail), plus whatever the "+" button or a swap has added. isDefaultBench
// stays on the fast in-memory BENCH/BENCH_LABEL path (no fetch, and it tracks a mid-session config
// change); anything picked by hand carries its own fetched series instead.
const EXTRA_COLOURS = ['var(--flat)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)'];

// the sentinel identifier for "the whole portfolio" as a comparison line — distinct from any real
// instrument's identifier, which is always an ISIN, so it can never collide with one
const PORTFOLIO_ID = '__portfolio';
const ALL_ID = '__all';           // "everything at once" — offered by the + compare picker only
// same idea, one sector's positions treated as a single instrument — see openSectorDetail
const SECTOR_ID = '__sector';

// the "discount up vola 50%" checkbox — a view preference like SHOW_MONEY, not part of DETAIL
// itself, so it survives closing and reopening the dialog on a different position
let VOLA_DOWNSIDE = true;
// same idea, for the chart's own y-axis: log by default, so a doubling reads the same size
// wherever on the line it happens — see y() in drawDetail for the actual mapping.
let LOG_SCALE = true;

function drawDetail(d, series, alignDate, range, custom, extras) {
  const W = 840, H = 300, T = 12, B = 22;
  let from, to;
  if (custom) {
    ({ from, to } = custom);
  } else {
    const pick = rangeStartFor(range, d, series);
    // No longer clamped to the main series' own first row: `rows` below still can't start any
    // earlier than that (iFrom's own Math.max(0, …) floors it there regardless), so for every
    // existing chart this changes nothing. What it does free up is `from` itself, used further
    // down to widen the shared x-axis for a sector/basket line — whose own data literally cannot
    // predate when it was first held — so a comparison line's earlier history has room to draw.
    from = pick || series.rows[0].date;
    to = series.rows[series.rows.length - 1].date;
  }
  // The same rows the map's range picker measures from — "last close at or before" each end, not
  // "first close on or after" the start. Otherwise a window opening on a weekend or a holiday
  // begins one session late here and on time there, and "3M" quietly means two different windows
  // depending on which chart is asking. It is also the row the percentages are relative to.
  const iFrom = Math.max(0, lastIndexAtOrBefore(series.rows, from));
  const iTo = lastIndexAtOrBefore(series.rows, to);
  let rows = iTo > iFrom ? series.rows.slice(iFrom, iTo + 1) : [];
  if (rows.length < 2) return null;
  // colour is keyed by what a line IS, not by its position in the list: the neutral grey stays
  // reserved for the real benchmark specifically, so a plain stock never inherits "the benchmark's
  // colour" just because it happens to end up first after the actual benchmark gets hidden
  let extraColourAt = 0;
  const secondaries = (extras || []).map((entry, i) => ({
    label: entry.isDefaultBench ? BENCH_LABEL : entry.label,
    identifier: entry.isDefaultBench ? null : entry.identifier,
    // no early clip any more (used to drop anything before rows[0].date) — a sector member's
    // pre-purchase history needs exactly that stretch; harmless for every other chart, since
    // `dates` never reaches back far enough to look any of it up there anyway.
    secRows: entry.isDefaultBench ? BENCH : entry.series.rows,
    // only ever set on a sector's own members (see openSectorDetail) — when this position was
    // actually bought, as opposed to secRows' own price history, which usually starts earlier
    firstActivity: entry.firstActivity || null,
    colour: entry.isDefaultBench ? EXTRA_COLOURS[0]
      : EXTRA_COLOURS[1 + (extraColourAt++ % (EXTRA_COLOURS.length - 1))],
    entryIndex: i,
  }));

  // The x-axis spaces points by index, not calendar time — normally harmless, since real trading
  // days are already close to evenly spaced. It breaks badly across a genuine gap in the price
  // history (a thinly-traded listing Yahoo has no data for over some stretch — Roche's RHO.DE
  // has one, 2019-09 to 2025-04): the two rows on either side land on ADJACENT x positions no
  // matter how many years actually separate them, so whatever real price move happened during
  // the gap draws as a single implausible jump. And that jump doesn't stay confined to this
  // line — the benchmark is looked up AT these same dates, so it visibly "jumps" too, even
  // though its own data has no gap at all.
  //
  // Rather than get the x-axis right in general (a bigger change, and every other line here is
  // already fine with index spacing), patch the one case that's actually broken: bridge a gap
  // with synthetic weekly points holding the last known price flat, so the x-axis allocates that
  // stretch roughly the width real trading days would have, and a still-continuous benchmark or
  // alt-benchmark reads its own real values there instead of two years apart read as one step.
  const GAP_DAYS = 20;                 // past a long holiday cluster; a real data gap, not a weekend
  const WEEK = 7 * 864e5;
  const bridged = [rows[0]];
  for (let i = 1; i < rows.length; i++) {
    const prevT = Date.parse(rows[i - 1].date), curT = Date.parse(rows[i].date);
    if ((curT - prevT) / 864e5 > GAP_DAYS) {
      for (let t = prevT + WEEK; t < curT; t += WEEK)
        bridged.push({ date: new Date(t).toISOString().slice(0, 10), close: rows[i - 1].close, filled: true });
    }
    bridged.push(rows[i]);
  }
  rows = bridged;
  const gapRuns = [];                  // [{ from, to }] — every bridged stretch, for the warning
  rows.forEach((r, i) => {
    if (!r.filled) return;
    if (!rows[i - 1] || !rows[i - 1].filled) gapRuns.push({ from: rows[i - 1].date, to: null });
    gapRuns[gapRuns.length - 1].to = rows[i + 1] ? rows[i + 1].date : r.date;
  });

  const at = lastAtOrBefore;
  // A sector/basket line's own data can't predate when it was first held, so its `rows` above
  // stops there — but a member's own price history usually goes back further, and this widens
  // the shared x-axis to fit that in too, rather than the axis being purely `rows`' own dates the
  // way it is for every other chart. Bounded to `from`/`to` — no wider than what was actually
  // picked — and only for a basket's members specifically (secondaries carrying firstActivity);
  // a plain compare-picker addition never widens anything.
  const isBasket = secondaries.some(s => s.firstActivity);
  // a basket's own line and label read black, not the usual --series-1 — set once, used for both
  // the line's stroke and its end-of-chart key text below
  const mainColour = isBasket ? '#000' : 'var(--series-1)';
  const dateSet = new Set(rows.map(r => r.date));
  if (isBasket) secondaries.forEach(s => s.secRows.forEach(r => {
    if (r.date >= from && r.date <= to) dateSet.add(r.date);
  }));
  const dates = [...dateSet].sort();
  // nearest trading day at or before — searches `dates` now, not `rows`, so it stays correct once
  // the two can differ in length (a basket's own rows never reach as far back as `dates` can)
  const xOf = date => {
    let lo = 0, hi = dates.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid] <= date) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found >= 0 ? found : null;
  };

  // every line is read as % against the tie point, so they are all 0 there and cross by
  // construction — a basket's own tie point is always its real first row (Y=0 where its line
  // actually starts), never the widened axis's own earlier start, which it has no value at all
  const anchor = isBasket ? rows[0].date
    : (alignDate && xOf(alignDate) !== null) ? dates[xOf(alignDate)] : dates[0];
  const stockAnchor = at(rows, anchor);
  const stockPct = r => (r.close / stockAnchor.close - 1) * 100;
  // looked up per date rather than mapped straight off `rows` (kept: the hover crosshair reads
  // back into it) — null wherever `rows` has nothing that far back, i.e. before a basket existed
  const stockVals = dates.map(dt => { const r = at(rows, dt); return r ? stockPct(r) : null; });
  // the stock's own row at each date, for the price shown alongside its name in the header and
  // the hover line — same lookup stockVals already does, kept separate since callers there want
  // the row (for priceTag, defined below) rather than the derived percentage
  const stockRowsAt = dates.map(dt => at(rows, dt));

  secondaries.forEach(s => {
    // bought partway through the window — not simply "existed from some date," but this specific
    // line's own firstActivity — crosses the primary's own line exactly there, in both
    // directions: the same ratio-against-one-price math the catch-up branch below already uses,
    // just anchored at the purchase date instead of at the first date this has *any* price for,
    // and drawn on both sides of it rather than only from there onward (see the dotted run this
    // feeds further down, in the actual path-drawing).
    const cut = s.firstActivity && s.firstActivity > anchor ? s.firstActivity : null;
    if (cut) {
      const cutRow = at(s.secRows, cut);
      const cutIdx = xOf(cut);
      const startFrac = (cutRow && cutRow.close > 0 && cutIdx != null && Number.isFinite(stockVals[cutIdx]))
        ? stockVals[cutIdx] / 100 : null;
      s.vals = startFrac == null ? dates.map(() => null) : dates.map(dt => {
        const r = at(s.secRows, dt);
        return (r && r.close > 0) ? ((1 + startFrac) * (r.close / cutRow.close) - 1) * 100 : null;
      });
      s.last = s.vals.filter(Number.isFinite).slice(-1)[0];
      return;
    }
    const anchorRow = at(s.secRows, anchor);
    // a positive close, not just any row — the portfolio-total line (secRows can legitimately be
    // 0 before the first position was ever bought) divides by zero exactly like a missing row
    // would, so both need the same fallback below
    if (anchorRow && anchorRow.close > 0) {
      // has real, usable data back to the global tie point — read it against that, exactly like
      // every other line, so they all cross at 0% there by construction
      s.vals = dates.map(dt => {
        const r = at(s.secRows, dt);
        return r ? (r.close / anchorRow.close - 1) * 100 : null;
      });
    } else {
      // it didn't exist yet at the tie point (an IPO, a later start than the chart's range, or —
      // for the portfolio total — before the first position was bought at all) — there's nothing
      // usable there to compare it against, so instead of resetting it to a false 0% on its first
      // day, pick it up wherever the primary stock's own line already is that day: "what if this
      // had been bought instead, right when it became available" is the fair comparison, and
      // understates nothing the way a fresh 0% start would
      const first = s.secRows.find(r => r.close > 0);
      const startI = first && xOf(first.date);
      const startFrac = (startI != null) ? stockVals[startI] / 100 : 0;
      s.vals = dates.map((dt, i) => {
        if (!first || dt < first.date) return null;
        const r = at(s.secRows, dt);
        if (!r || !(r.close > 0)) return null;
        return ((1 + startFrac) * (r.close / first.close) - 1) * 100;
      });
    }
    s.last = s.vals.filter(Number.isFinite).slice(-1)[0];
  });

  // Volatility rides this chart's y-axis on a scale of its own. The two lines are in annualised
  // per cent of sigma, not per cent of price change, and reading them against the same 0% would
  // mean nothing — hence the second pair of axis labels further down, and the deliberately
  // background-ish dashing (see .dtvola) that keeps them from reading as another price line.
  //
  // Computed over series.rows — the WHOLE history, not the window on screen — so the trailing
  // window behind the left edge is made of real days. Computing it on the visible slice instead
  // would leave the annual line blank for the first year of every range, and "1y" would show no
  // annual volatility at all.
  // The 1-year rolling window alongside a vanilla EWMA (λ=0.94, RiskMetrics' own constant) — the
  // 1-month window was dropped after comparing the two: it rides a one-day spike at full strength
  // for 21 days and then drops it in a single step, drawing as a plateau with a cliff on both
  // edges, where EWMA (no window, no edge to fall off) fades the same spike out smoothly instead.
  const VOLA_SPECS = [
    { label: 'σ 1y', kind: 'window', window: 252, colour: 'var(--vola-1)', cls: '' },
    { label: 'σ ewma', kind: 'ewma', colour: 'var(--vola-3)', cls: ' dtvola-e' },
  ];
  const upWeight = VOLA_DOWNSIDE ? 0.5 : 1;
  const volas = VOLA_SPECS.map(spec => {
    const full = spec.kind === 'ewma' ? volatilityEwma(series.rows, undefined, undefined, upWeight)
                                       : volatilitySeries(series.rows, spec.window, undefined, upWeight);
    // read at the visible dates under the same "last trading day at or before" rule every other
    // line here follows, so a bridged gap holds the last real sigma flat rather than breaking
    const vals = dates.map(dt => {
      const r = at(full, dt);
      return r && Number.isFinite(r.vola) ? r.vola : null;
    });
    return { ...spec, vals, last: vals.filter(Number.isFinite).slice(-1)[0] };
  });
  const volaVals = volas.flatMap(v => v.vals.filter(Number.isFinite));
  const vLo = volaVals.length ? Math.min(...volaVals) : 0;
  const vHi = volaVals.length ? Math.max(...volaVals) : 0;

  const values = [...stockVals.filter(Number.isFinite), ...secondaries.flatMap(s => s.vals.filter(Number.isFinite)), 0];
  const lo = Math.min(...values), hi = Math.max(...values);
  // No padding on either edge: each bound is the actual all-time low/high for the window shown —
  // the most either line, stock or benchmark, ever fell or rose — so the chart never implies more
  // room than the data has evidence for, above a peak or below a trough alike. Guard against the
  // one degenerate case a flat pair of bounds would divide by zero on: a dead-flat line.
  const yLo = lo, yHi = hi > lo ? hi : lo + 1;
  // Every line here is already a % against the anchor (see stockPct/s.vals above), so "log scale"
  // means log of the index value that % implies — 100 at the anchor, 100+v everywhere else, never
  // ≤0 since a real price can fall to zero but not past it. Same gridline values either way (see
  // axisTexts below) — only where each one actually lands on screen changes, compressing the top
  // of a big winner's line and expanding a small move near the anchor, the way a real log axis does.
  const logOf = v => Math.log(Math.max(1e-6, 100 + v));
  const y = LOG_SCALE
    ? v => T + (H - T - B) * (1 - (logOf(v) - logOf(yLo)) / (logOf(yHi) - logOf(yLo)))
    : v => T + (H - T - B) * (1 - (v - yLo) / (yHi - yLo));

  // Both sigma lines share ONE FIXED scale, 0-200% annualised, stretched across the chart's whole
  // height — fixed rather than fit to this window's own min/max, so a line's height means the same
  // thing on every chart: 40% sigma looks the same whether it's the calmest name in the portfolio
  // or the wildest one, which a fit-to-data scale would never give you (and would also divide by
  // zero on a dead-flat window). 200% covers everything held here short of the handful of small-
  // caps that spike past it (POET has touched 350%) — those don't get their own scale, they get a
  // flat spike drawn just above the top instead. That's real information — "this went off the top
  // of an already generous scale" — not a chart that quietly re-stretches every time one name has
  // a rough month.
  const VOLA_LO = 0, VOLA_HI = 200, VOLA_CLAMP = 210;   // CLAMP is deliberately off-scale — see above
  // Straight to pixels, not through y(): y() is keyed to this window's own yLo/yHi (and, under
  // LOG_SCALE, is nonlinear in them), so routing a fixed sigma value through it would make the
  // sigma line's screen position drift with the window even though the value and its axis labels
  // don't move. volaToChart instead lands directly on the same fixed fraction of the plot height
  // every time, keeping the 0-200% scale actually fixed regardless of range or scale mode.
  const volaToChart = v =>
    T + (H - T - B) * (1 - ((v > VOLA_HI ? VOLA_CLAMP : v) - VOLA_LO) / (VOLA_HI - VOLA_LO));
  const yVola = v => volaToChart(v);
  // One decimal or none, decided once for the whole chart rather than per label: a bond fund
  // living between 2% and 11% would otherwise print "σ 11%" against "σ 2.0%" at the other end of
  // the same axis and read as two different scales. The decimal comes out for a low or a narrow
  // range — both cases where whole points would round the whole spread away.
  const volaDp = (vHi < 10 || vHi - vLo < 5) ? 1 : 0;
  const fmtVola = v => `${v.toFixed(volaDp)}%`;

  // the left margin is whatever the widest y-axis label needs, so a big swing (a multi-bagger's
  // "+10000%") never runs past the left edge — same sizing rule as the right margin below
  const axisTexts = [0, 1, 2, 3, 4].map(i => {
    const v = yLo + (yHi - yLo) * i / 4;
    return `${v >= 0 ? '+' : ''}${Math.round(v)}%`;
  });
  const L = Math.max(34, 10 + Math.max(...axisTexts.map(t => t.length)) * 5.6);

  // The label's own last quote — in the portfolio currency (row.close, already converted on
  // write), the same figure every other price on the page shows, not the native quote it
  // actually trades in. Masked the same way every other price is when "Show €" is off. Skipped
  // for a synthetic index line (the whole Portfolio, or one sector, treated as a single
  // instrument): its "close" is a return index starting at 100, not a price in any currency, and
  // printing a currency symbol in front of it would read as one.
  // Rounded to a whole number for anything €10 or over, same as everywhere else on the page — but
  // a sub-€10 quote gets one decimal instead, so a cheap name still shows two digits ("€5.3")
  // rather than one ("€5") that rounding would otherwise throw away.
  const priceTag = (row, identifier) => {
    if (!row || identifier === PORTFOLIO_ID || identifier === SECTOR_ID) return '';
    if (!SHOW_MONEY) return ' ' + masked();
    const dp = Math.abs(row.close) < 10 ? 1 : 0;
    return ` ${ccySymbol()}${row.close.toFixed(dp)}`;
  };
  const lastDate = dates[dates.length - 1];
  // per date, same formatting as the on-chart key label above — the header and the hover line
  // both name the stock's price at whichever date is current, so they share this rather than
  // each re-deriving it
  const stockPriceTags = stockRowsAt.map(r => priceTag(r, d.identifier));
  // the right margin is whatever the end labels need, so they can never be clipped
  const lastStock = stockVals[stockVals.length - 1];
  const keys = [{ text: `${d.label} ${fmtPct(lastStock)}${priceTag(rows[rows.length - 1], d.identifier)}`,
                  v: lastStock, colour: mainColour }];
  secondaries.forEach(s => {
    if (Number.isFinite(s.last))
      keys.push({ text: `${s.label} ${fmtPct(s.last)}${priceTag(at(s.secRows, lastDate), s.identifier)}`,
                  v: s.last, colour: s.colour, entryIndex: s.entryIndex });
  });
  // the sigma lines are named the same way, but placed through their own scale: v is handed over
  // already in chart space, so the collision walk below treats them as just two more labels and
  // the leader lines land on the right place without knowing anything about the second unit
  volas.forEach(v => {
    if (Number.isFinite(v.last))
      // py, not v: its position is already fixed pixels (see volaToChart above) — routing it
      // through y() like the price keys below would reintroduce the same window-dependent drift
      // on the label that volaToChart exists to keep the line itself free of.
      keys.push({ text: `${v.label} ${fmtVola(v.last)}`, py: volaToChart(v.last), colour: v.colour });
  });
  const R = Math.min(210, 14 + Math.max(...keys.map(k => k.text.length)) * 5.6);
  const fits = Math.floor((R - 14) / 5.6);              // a very long name gets clipped, not the label
  keys.forEach(k => {
    if (k.text.length > fits) k.text = k.text.slice(0, Math.max(4, fits - 1)) + '…';
  });
  const x = i => L + (W - L - R) * (i / (dates.length - 1));
  secondaries.forEach(s => {
    // date carried alongside (not just [x, value]) so the path-drawing below can still tell,
    // after this filters the gaps out, which of the remaining points fall before this member's
    // own firstActivity — the dotted/solid split there needs to know that, not just where to draw
    s.pts = s.vals.map((v, i) => Number.isFinite(v) ? [x(i), v, dates[i]] : null).filter(Boolean);
  });

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `${d.label} against ${secondaries.map(s => s.label).join(', ') || 'nothing'},` +
                  ` in per cent from ${anchor}` +
                  (volaVals.length ? `, plus annualised volatility (${volas.map(v => v.label).join(', ')}),` +
                                     ` ranging ${Math.round(vLo)}% to ${Math.round(vHi)}%` : '') });

  for (let i = 0; i <= 4; i++) {
    const v = yLo + (yHi - yLo) * i / 4;
    svg.appendChild(el('line', { x1: L, y1: y(v), x2: W - R, y2: y(v), class: 'dtgrid' }));
    const t = el('text', { x: L - 6, y: y(v) + 3, class: 'dtaxis', 'text-anchor': 'end' });
    t.textContent = axisTexts[i];
    svg.appendChild(t);
  }
  svg.appendChild(el('line', { x1: L, y1: y(0), x2: W - R, y2: y(0), class: 'dtzero' }));

  // The sigma scale's two ends, on the same left axis as the % labels but stepped inward and in
  // the annual line's colour, so it reads at a glance that this axis carries a second unit and
  // which lines own it. These name the FIXED scale (0%/200%), not this window's own min/max — the
  // whole point of fixing the scale is that this axis reads the same on every chart, unlike the %
  // bounds above which move with the data.
  if (volaVals.length) {
    [[VOLA_HI, T + 15], [VOLA_LO, H - B - 7]].forEach(([v, ty]) => {
      const t = el('text', { x: L - 6, y: ty, class: 'dtvolaaxis', 'text-anchor': 'end',
                             fill: 'var(--vola-1)' });
      t.textContent = `σ ${fmtVola(v)}`;
      svg.appendChild(t);
    });
  }
  // year labels, plus small ticks along the bottom marking quarters — April, July, October, never
  // January, since that boundary already has the year label above to carry it. Zoomed under a
  // year, quarters would land three or fewer per chart — too sparse to read anything from — so
  // every month gets its own tick and a single-letter label instead, except where that letter
  // would land right on top of a year label already claiming the same spot.
  const spanDays = (Date.parse(dates[dates.length - 1]) - Date.parse(dates[0])) / 864e5;
  const monthMode = spanDays < 365;
  const MONTH_LETTER = 'JFMAMJJASOND';
  // a range starting mid-year (a drag selection, a "1y"/"5y" button) shouldn't claim that year
  // with a label at the left edge — it isn't really where that year begins, just where the view
  // happens to cut in. Only a range that genuinely starts in January gets to show it up front;
  // priming lastYear with the real starting year everywhere else skips that first, false label.
  let lastYear = (+dates[0].slice(5, 7) === 1) ? '' : dates[0].slice(0, 4);
  // same idea one level down: a range that starts on, say, the 20th of April isn't where April
  // begins either, so priming lastMonth the same way keeps that leading tick from claiming a
  // month (or quarter) it only partly covers. <=3 allows for a weekend or holiday pushing the
  // first trading day of a genuine month-start forward a little, same slack every other month
  // boundary in this walk already gets for free by only checking when the month value changes.
  const startDay = +dates[0].slice(8, 10);
  let lastMonth = startDay <= 3 ? '' : String(+dates[0].slice(5, 7));
  dates.forEach((dt, i) => {
    const yr = dt.slice(0, 4), mi = +dt.slice(5, 7);      // mi: 1..12
    const newYear = yr !== lastYear;
    if (newYear) {
      lastYear = yr;
      const t = el('text', { x: x(i), y: H - 6, class: 'dtaxis', 'text-anchor': 'middle' });
      t.textContent = yr;
      svg.appendChild(t);
      // in quarter mode January never qualifies as a quarter (only April/July/October do), so
      // without this the year boundary itself would be the one tick-less label on the axis;
      // month mode already draws January's own tick below, so skip it here to avoid a double line
      if (!monthMode) svg.appendChild(el('line',
        { x1: x(i), y1: H - B, x2: x(i), y2: H - B + 5, class: 'dtqtick' }));
    }
    if (String(mi) === lastMonth) return;
    lastMonth = String(mi);
    if (!monthMode && mi !== 4 && mi !== 7 && mi !== 10) return;
    const tx = x(i);
    svg.appendChild(el('line', { x1: tx, y1: H - B, x2: tx, y2: H - B + 5, class: 'dtqtick' }));
    if (monthMode && !newYear) {
      const t = el('text', { x: tx, y: H - 6, class: 'dtaxis', 'text-anchor': 'middle' });
      t.textContent = MONTH_LETTER[mi - 1];
      svg.appendChild(t);
    }
  });

  // `style` used to be a plain "dashed?" boolean (the bridged-gap look); it now names whichever
  // dtline-* modifier applies, since there are two independent reasons a run can be non-solid —
  // a bridged data gap, or a stretch before this member was actually bought — and they read
  // differently on purpose (see .dtline-preown vs .dtline-fill in the CSS).
  const path = (pts, stroke, style) => svg.appendChild(el('path', {
    d: pts.map((p, i) => `${i ? 'L' : 'M'} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' '),
    class: 'dtline' + (style ? ' ' + style : ''), stroke,
  }));
  // sigma first, so it sits behind every price line rather than over them. A stretch with no full
  // trailing window behind it (the start of a short history) breaks the line instead of bridging
  // it — the same refusal to draw what isn't there that the dashed gap runs stand for.
  const volaPath = (pts, v) => svg.appendChild(el('path', {
    d: pts.map((p, i) => `${i ? 'L' : 'M'} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' '),
    class: 'dtvola' + v.cls, stroke: v.colour,
  }));
  volas.forEach(v => {
    let run = [];
    v.vals.forEach((val, i) => {
      if (Number.isFinite(val)) { run.push([x(i), yVola(val)]); return; }
      if (run.length > 1) volaPath(run, v);
      run = [];
    });
    if (run.length > 1) volaPath(run, v);
  });
  secondaries.forEach(s => {
    if (s.pts.length < 2) return;
    // no cutover (a plain compare line, or a basket member already held before the window
    // opened) — one solid run, same as always
    if (!s.firstActivity) { path(s.pts.map(p => [p[0], y(p[1])]), s.colour); return; }
    // otherwise split into a dotted run before this member was actually bought and a solid one
    // after — the two meet exactly at firstActivity, which is also where s.vals crosses the
    // primary's own line (see the `cut` branch above), so the dotted run reads as "this is what
    // it was doing before it was one of your positions," not as a second, disconnected line
    let run2 = [s.pts[0]], runPre = s.pts[0][2] < s.firstActivity;
    for (let i = 1; i < s.pts.length; i++) {
      const pre = s.pts[i][2] < s.firstActivity;
      if (pre !== runPre) {
        path(run2.map(p => [p[0], y(p[1])]), s.colour, runPre ? 'dtline-preown' : '');
        run2 = [s.pts[i - 1]];
        runPre = pre;
      }
      run2.push(s.pts[i]);
    }
    path(run2.map(p => [p[0], y(p[1])]), s.colour, runPre ? 'dtline-preown' : '');
  });
  // the stock's own path breaks into solid/dashed runs at each bridged gap: an edge is "filled"
  // if either point it connects is a synthetic one, so the dashing starts and ends exactly on the
  // last real point either side, and the two styles always meet rather than leaving a visible seam.
  // Positioned by xOf(r.date), not by its own index in `rows` — the two only coincide when the
  // shared axis is exactly `rows`' own dates, which a widened basket axis no longer is.
  const stockPts = rows.map(r => [x(xOf(r.date)), y(stockPct(r)), !!r.filled]);
  let run = [stockPts[0]], runFill = null;
  for (let i = 1; i < stockPts.length; i++) {
    const edgeFill = stockPts[i][2] || stockPts[i - 1][2];
    if (runFill === null) runFill = edgeFill;
    if (edgeFill !== runFill) {
      path(run, mainColour, runFill ? 'dtline-fill' : '');
      run = [stockPts[i - 1]];
      runFill = edgeFill;
    }
    run.push(stockPts[i]);
  }
  path(run, mainColour, runFill ? 'dtline-fill' : '');

  if (anchor !== dates[0]) {                              // show what the lines were tied to
    const i = xOf(anchor);
    svg.appendChild(el('line', { x1: x(i), y1: T, x2: x(i), y2: H - B, class: 'dtanchor' }));
  }

  // one marker per day, not per trade: a savings-plan top-up routinely books as two or three
  // separate orders on the same day (see Alphabet C, 2026-02-05 — one whole share, one fractional
  // remainder), and those would otherwise stack as identical, individually-unclickable circles at
  // the exact same point. Group first, so the marker underneath is always the thing you can hit.
  const byDay = new Map();
  dealsOf(d).filter(t => t.datetime.slice(0, 10) >= from).forEach(t => {
    const day = t.datetime.slice(0, 10);
    (byDay.get(day) || byDay.set(day, []).get(day)).push(t);
  });
  const markNodes = [...byDay.entries()].map(([day, trades]) => {
    const i = xOf(day);
    const r = at(rows, day);                 // looked up by date, not rows[i] — see stockPts above
    if (i === null || !r) return null;
    const type = trades.every(t => t.type === trades[0].type) ? trades[0].type : 'mixed';
    const cx = x(i), cy = y(stockPct(r));
    const node = el('circle', { cx, cy, r: 4.2, class: 'dtmark ' + type });
    svg.appendChild(node);
    // cx/cy carried alongside the node so a click that misses the tiny circle can still snap to
    // it by proximity (see renderDetail's click handler) — the node's own attributes would work
    // too, but re-parsing them on every click is needless when this is computed right here anyway
    return { node, trades, day, close: r.close, aligned: anchor === dates[i], cx, cy };
  }).filter(Boolean);

  // Place the end labels at their line, then push apart if they would collide, keeping both
  // inside. MIN_GAP tracks .dtkey's font size — enough to clear the glyphs, and no more.
  //
  // It is the *preferred* gap, not a floor: "[All]" puts every tracked name on the chart at once,
  // far more labels than the height can seat at that spacing, and pushing them apart regardless
  // would run the surplus off the bottom where the viewBox clips it away entirely. Compressing to
  // whatever the chart actually has keeps every line named, which matters more than the breathing
  // room does — with few enough labels to fit, this is exactly MIN_GAP and nothing changes.
  const MIN_GAP = 9;
  const top0 = T + 8, bottom0 = H - B - 2;
  const gap = keys.length > 1 ? Math.min(MIN_GAP, (bottom0 - top0) / (keys.length - 1)) : MIN_GAP;
  const keyY = k => k.py != null ? k.py : y(k.v);        // py: already pixels (sigma); v: needs y()
  keys.forEach(k => { k.y = keyY(k); });
  keys.sort((a, b) => a.y - b.y);
  for (let i = 1; i < keys.length; i++)
    if (keys[i].y - keys[i - 1].y < gap) keys[i].y = keys[i - 1].y + gap;
  const overflow = keys[keys.length - 1].y - bottom0;
  if (overflow > 0) keys.forEach(k => { k.y -= overflow; });
  const top = top0 - keys[0].y;
  if (top > 0) keys.forEach(k => { k.y += top; });
  keys.forEach(k => {
    if (Math.abs(k.y - keyY(k)) > 1.5)                   // moved: draw a leader to its line
      svg.appendChild(el('line', { x1: W - R - 1, y1: keyY(k), x2: W - R + 4, y2: k.y - 3,
                                   class: 'dtgrid' }));
    const t = el('text', { x: W - R + 6, y: k.y, class: 'dtkey', fill: k.colour });
    t.textContent = k.text;
    svg.appendChild(t);
    // fed back onto the matching secondaries[] entry, not just kept on the (sorted-by-y, so
    // reordered) keys array — renderDetail wires the click there, keyed by entryIndex
    if (k.entryIndex != null) secondaries[k.entryIndex].node = t;
  });

  // value bar: what the position was actually worth (euros, not per cent) on every day shown,
  // one column per date, coloured through the same red/green ramp the map's tiles use — same x
  // positions as the line chart above it (L/R/x carry over unchanged) so the two stay aligned
  // when the range buttons change which days are in view.
  const VALH = 100;   // half of the price chart's own height — the viewBox's aspect ratio, not a
                       // CSS cap, is what keeps this in horizontal sync with it (see .dtvalue)
  const vals = valueOverTime(d, series, rows);
  const ath = Math.max(0, ...vals.map(v => v.cur));
  const barW = (W - L - R) / Math.max(1, dates.length - 1);
  const valueSvg = el('svg', { viewBox: `0 0 ${W} ${VALH}`, role: 'img', class: 'dtvalue',
    'aria-label': `${d.label}'s value over the same period, area by day` });
  vals.forEach((v, i) => {
    const h = ath > 0 ? Math.max(0, v.cur / ath) * VALH : 0;
    const fill = gradeColor(Math.abs(v.ret) < 0.005 ? NaN : v.ret, false);
    valueSvg.appendChild(el('rect', {
      x: x(i) - barW / 2, y: VALH - h, width: barW, height: h, fill,
    }));
  });
  // ATH is a property of the whole window and stays put; CLS and INV describe one day, so the
  // crosshair retargets them at whatever day it is over (see valueAt() in renderDetail)
  let clsLabel = null, invLabel = null;
  if (ath > 0) {
    const athLabel = el('text', { x: L, y: 12, class: 'dtaxis', 'text-anchor': 'start' });
    athLabel.textContent = `ATH ${fmtMoney(ath)}`;
    valueSvg.appendChild(athLabel);
    clsLabel = el('text', { x: L, y: 24, class: 'dtaxis', 'text-anchor': 'start' });
    valueSvg.appendChild(clsLabel);
    invLabel = el('text', { x: L, y: 36, class: 'dtaxis', 'text-anchor': 'start' });
    valueSvg.appendChild(invLabel);
  }

  // dates/stockVals/secondaries/x plus the margins: everything renderDetail needs to turn a
  // pointer position back into "which day is this" for the hover crosshair, and each secondary's
  // .node back into "which slot was clicked", without redoing this geometry
  return { svg, valueSvg, from: rows[0].date, anchor, stock: lastStock, secondaries, volas,
           marks: markNodes, dates, stockVals, stockPriceTags, gapRuns, vals, clsLabel, invLabel,
           // per date, not per row — same reason stockVals moved off a straight rows.map: false
           // (not "held flat") for any date before a basket's own rows start, which is correct,
           // that stretch isn't a bridged gap, it's genuinely before there was anything to hold
           filled: dates.map(dt => { const r = at(rows, dt); return !!(r && r.filled); }),
           x, L, R, T, B, H, W };
}

let DETAIL = null;                                    // { d, series, alignDate }

function renderDetail() {
  const body = document.getElementById('dtBody');
  const { d, series, alignDate, range, customRange, extras } = DETAIL;
  // a drag selection isn't any preset's range, even though DETAIL.range still names whichever
  // button was on before the drag (it's the escape hatch back out — see the drag handler below) —
  // so leave every button off while a custom window is showing, rather than a stale preset lit
  // for a range it no longer matches.
  document.querySelectorAll('#dtRange button').forEach(b =>
    b.classList.toggle('on', !customRange && b.dataset.range === range));
  let drawn = null;
  try {
    drawn = series && drawDetail(d, series, alignDate, range, customRange, extras);
  } catch (err) {
    body.innerHTML = `<div class="empty">chart error: ${(err && err.message) || err}</div>`;
    return;
  }
  if (!drawn) {
    const key = seriesKey(d);
    body.innerHTML = `<div class="empty">no data — ${key ? '' : 'register the instrument, then '}run` +
      ` <code>python3 scripts/update_prices.py ${key || '…'} --from ${TIMELINE_START}</code></div>`;
    return;
  }
  const title = document.getElementById('dtTitle');
  const sub = document.getElementById('dtSub');
  const vals = document.getElementById('dtVals');
  title.textContent = d.label || d.name;
  // the price named here is always the anchor's own — the day "0 %" refers to — never the latest
  // quote or the hovered day, since this line is describing what the anchor point actually was
  const anchorPrice = (() => {
    const i = drawn.dates.indexOf(drawn.anchor);
    return i >= 0 ? drawn.stockPriceTags[i] : '';
  })();
  // built once so hovering can restore exactly this on pointerleave, instead of re-deriving it
  const subAt = (day, isFilled) =>
    `${d.depot} ·${anchorPrice} 0 % at ${drawn.anchor}` +
    (day ? ` — ${day}` : '') +
    (isFilled ? ' (no data — held flat)' : '');
  // every line on the chart reports here at the crosshair, sigma included — unsigned, since it is
  // a spread and not a change, which is also what tells the two units apart in one line of text
  // stock can be non-finite now too — the crosshair sitting before a basket line's own first
  // date (see drawDetail's widened axis) — same "nothing to show" dash every other line here uses
  const valsAt = (stock, secVals, volaVals, priceTag) =>
    `${d.label}${priceTag} ${Number.isFinite(stock) ? fmtPct(stock) : '–'}` +
    drawn.secondaries.map((s, i) =>
      Number.isFinite(secVals[i]) ? ` · ${s.label} ${fmtPct(secVals[i])}` : '').join('') +
    drawn.volas.map((v, i) =>
      Number.isFinite(volaVals[i]) ? ` · ${v.label} ${volaVals[i].toFixed(1)}%` : '').join('');
  const defaultSub = subAt(null, false);
  const defaultVals = valsAt(drawn.stock, drawn.secondaries.map(s => s.last),
                             drawn.volas.map(v => v.last),
                             drawn.stockPriceTags[drawn.stockPriceTags.length - 1]);
  sub.textContent = defaultSub;
  vals.textContent = defaultVals;

  // no price history for a stretch (a thinly-traded listing Yahoo has gaps for) — the dashed
  // the dashed run on the chart already shows what this covers; just say when
  const warn = document.getElementById('dtWarn');
  warn.hidden = !drawn.gapRuns.length;
  if (drawn.gapRuns.length) {
    warn.textContent = `⚠ no price data ` +
      drawn.gapRuns.map(g => `${g.from} → ${g.to}`).join(', ');
  }

  const tip = document.createElement('div');
  tip.className = 'dt-tip';
  const crosshair = el('line', { x1: 0, y1: drawn.T, x2: 0, y2: drawn.H - drawn.B, class: 'dtcrosshair' });
  drawn.svg.appendChild(crosshair);
  body.replaceChildren(drawn.svg, drawn.valueSvg, tip);

  // clicking any comparison line's own end-label swaps it for another stock's price history, or
  // removes it — a plain <select>, floated near the label like the trade tooltip is, rather than
  // a bespoke dropdown for what's fundamentally one choice from a list. Built on click, not on
  // every render, so it costs nothing when nobody uses it.
  drawn.secondaries.forEach(s => {
    if (!s.node) return;
    s.node.style.cursor = 'pointer';
    s.node.addEventListener('click', e => {
      e.stopPropagation();   // else this also reaches the svg's own click handler underneath it
      // "was this ever the benchmark slot" has to survive a swap, or resetting back only works
      // once — isBenchSlot is set the first time and then just carried forward on every rewrite
      const cur = extras[s.entryIndex];
      const isBenchSlot = !!(cur && (cur.isDefaultBench || cur.isBenchSlot));
      openStockPicker(s.node, {
        resetLabel: isBenchSlot ? BENCH_LABEL : null,
        showHide: true,
        currentIdentifier: s.identifier,
      }, async val => {
        if (val === '__hide') { extras.splice(s.entryIndex, 1); renderDetail(); return; }
        if (val === '__reset') { extras[s.entryIndex] = { isDefaultBench: true }; renderDetail(); return; }
        if (val === PORTFOLIO_ID) {
          extras[s.entryIndex] = { label: 'Portfolio', identifier: PORTFOLIO_ID,
                                   series: await portfolioSeries(), isBenchSlot };
          renderDetail();
          return;
        }
        const cand = benchmarkCandidates().find(c => c.identifier === val);
        const ser = await loadSeries(seriesKey(cand));
        if (!ser) { vals.textContent = `${defaultVals} — no price history for ${cand.label}`; return; }
        extras[s.entryIndex] = { label: cand.label, identifier: cand.identifier, series: ser, isBenchSlot };
        renderDetail();
      });
    });
  });

  // hover anywhere over the plot: a vertical line at the nearest trading day, and the subheader
  // swapped to that day's numbers instead of today's — pointermove fires on the svg as a whole, so
  // this reads even while the cursor sits over a trade marker or one of the lines themselves.
  // hoverDay tracks what's currently under the crosshair so a plain click can tie the lines there
  // too, the same re-anchor a trade marker's own click already does — click is meaningless without
  // a day under it, so it's a no-op wherever pointermove last cleared this back to null.
  const { dates, stockVals, secondaries, volas, filled, x, L, R } = drawn;
  // CLS and INV follow the crosshair; passing null puts them back on the last day in the window,
  // which is what they read when nothing is hovered
  const valueAt = i => {
    if (!drawn.clsLabel) return;
    const v = drawn.vals[i == null ? drawn.vals.length - 1 : i];
    if (!v) return;
    drawn.clsLabel.textContent = `CLS ${fmtMoney(v.cur)}`;
    drawn.invLabel.textContent = `INV ${fmtMoney(v.cost)}`;
  };
  valueAt(null);
  let hoverDay = null;
  // drag-to-zoom: pointerdown marks where a possible drag starts, pointermove past a day's width
  // turns it into one (dragMoved), pointerup on a real drag sets the custom range and redraws.
  // click still does the old "tie the lines here" — dragMoved gates which one a release means,
  // since a plain click also fires pointerdown/pointerup a few pixels apart in the same spot.
  let dragStartI = null, dragMoved = false;
  const selectBand = el('rect', { x: 0, y: drawn.T, width: 0, height: drawn.H - drawn.B - drawn.T,
                                  class: 'dtselect' });
  drawn.svg.appendChild(selectBand);
  const idxAt = vx => Math.max(0, Math.min(dates.length - 1,
    Math.round((vx - L) / (drawn.W - L - R) * (dates.length - 1))));
  const vxOf = e => {
    const rect = drawn.svg.getBoundingClientRect();
    return (e.clientX - rect.left) / rect.width * drawn.W;
  };
  const vyOf = e => {
    const rect = drawn.svg.getBoundingClientRect();
    return (e.clientY - rect.top) / rect.height * drawn.H;
  };
  drawn.svg.addEventListener('pointerdown', e => {
    const vx = vxOf(e);
    if (vx < L || vx > drawn.W - R) return;
    dragStartI = idxAt(vx);
    dragMoved = false;
    drawn.svg.setPointerCapture?.(e.pointerId);
  });
  drawn.svg.addEventListener('pointermove', e => {
    const vx = vxOf(e);
    if (dragStartI !== null) {
      const i = idxAt(vx);
      hoverDay = dates[i];   // so a click that turns out not to be a drag still has a day to use
      if (i !== dragStartI) dragMoved = true;
      const a = Math.min(dragStartI, i), b = Math.max(dragStartI, i);
      selectBand.setAttribute('x', x(a));
      selectBand.setAttribute('width', Math.max(0, x(b) - x(a)));
      selectBand.classList.add('on');
      crosshair.classList.remove('on');
      valueAt(null);
      return;
    }
    if (vx < L || vx > drawn.W - R) {
      hoverDay = null;
      crosshair.classList.remove('on');
      sub.textContent = defaultSub;
      vals.textContent = defaultVals;
      valueAt(null);
      return;
    }
    const i = idxAt(vx);
    hoverDay = dates[i];
    crosshair.setAttribute('x1', x(i)); crosshair.setAttribute('x2', x(i));
    crosshair.classList.add('on');
    sub.textContent = subAt(dates[i], filled[i]);
    vals.textContent = valsAt(stockVals[i], secondaries.map(s => s.vals[i]), volas.map(v => v.vals[i]),
                              drawn.stockPriceTags[i]);
    valueAt(i);
  });
  drawn.svg.addEventListener('pointerup', e => {
    if (dragStartI === null) return;
    const i = idxAt(vxOf(e));
    const a = Math.min(dragStartI, i), b = Math.max(dragStartI, i);
    const madeSelection = dragMoved && b > a;
    dragStartI = null;
    selectBand.classList.remove('on');
    drawn.svg.releasePointerCapture?.(e.pointerId);
    if (madeSelection) {
      DETAIL.customRange = { from: dates[a], to: dates[b] };
      renderDetail();
    }
  });
  drawn.svg.addEventListener('pointerleave', () => {
    if (dragStartI !== null) return;   // pointer capture keeps a drag going past the edge
    hoverDay = null;
    crosshair.classList.remove('on');
    sub.textContent = defaultSub;
    vals.textContent = defaultVals;
    valueAt(null);
  });
  // Click a day to tie every line to 0% there; click the marked day again to let go of it.
  //
  // Two things make that harder than it sounds, and both are why this reads the event rather than
  // comparing dates. The day comes from the click's own coordinates, not from whatever the last
  // pointermove left in hoverDay: setting the anchor re-renders, rebuilding this closure with
  // hoverDay back at null, so a second click without moving the pointer used to read null and
  // return. And the second click is matched by *position*, not by date, because the axis labels
  // change width when the anchor moves — L and R with them — which slides every day a pixel or two
  // sideways under a stationary cursor. Comparing dates would find the neighbouring day and
  // silently re-anchor, which is exactly what it looks like when clicking twice does nothing.
  // Two tests, because each covers where the other fails. Same index catches a sparse window,
  // where a month of trading days sits tens of pixels apart and a click never lands exactly on a
  // tick. Same pixel catches a dense one, where years of days are sub-pixel apart and the axis
  // shift alone is enough to move the index by one under a stationary cursor. Either counts as
  // "the day already marked"; on a sparse window the neighbouring day is far enough away in
  // pixels, and on a dense one it is not separately clickable to begin with.
  const ANCHOR_HIT = 5;                  // viewBox units, ~0.6% of the plot
  // A buy/sell dot is its own click target (see drawn.marks.forEach below) and already wins
  // whenever the click lands exactly on it, thanks to stopPropagation there. This is the near
  // miss: pinning to a purchase date shouldn't require hitting a ~4px circle dead-centre, so a
  // click that lands close to one (but not close enough to trigger its own listener) still snaps
  // to that dot's day instead of whatever trading day happens to sit under the pixel.
  const MARK_HIT = 7;                    // viewBox units — a bit more forgiving than the dot itself
  drawn.svg.addEventListener('click', e => {
    if (dragMoved) { dragMoved = false; return; }   // that click was the tail end of a real drag
    const vx = vxOf(e);
    if (vx < L || vx > drawn.W - R) return;
    const vy = vyOf(e);
    const nearMark = drawn.marks.find(m => Math.hypot(m.cx - vx, m.cy - vy) <= MARK_HIT);
    const i = idxAt(vx);
    const day = nearMark ? nearMark.day : dates[i];
    // only when an anchor is actually set: with none, drawn.anchor is just the first day in the
    // window, and treating a click there as "clear" would swallow it instead of anchoring
    const anchorI = DETAIL.alignDate ? dates.indexOf(drawn.anchor) : -1;
    const onAnchor = DETAIL.alignDate != null && (day === DETAIL.alignDate ||
      (anchorI >= 0 && (i === anchorI || Math.abs(vx - x(anchorI)) <= ANCHOR_HIT)));
    DETAIL.alignDate = onAnchor ? null : day;
    renderDetail();
  });

  drawn.marks.forEach(m => {
    if (m.aligned) m.node.classList.add('on');
    m.node.addEventListener('pointerenter', () => {
      const line = t => `${num(t.shares).toLocaleString('de-DE')} × ${fmtMoney2(num(t.price))}` +
        ` = ${fmtMoney2(num(t.amount))}`;
      let head;
      if (m.trades.length === 1) {
        const t = m.trades[0];
        head = `<b>${t.type === 'buy' ? 'Buy' : 'Sell'}</b> ${m.day}<br>${line(t)}<br>`;
      } else {
        // the average is what one order at this size and price would have looked like — same
        // shares and amount as the individual trades sum to, just undivided — with each real
        // trade listed below it in grey so the split itself is still visible, not hidden by it
        const shares = m.trades.reduce((s, t) => s + num(t.shares), 0);
        const amount = m.trades.reduce((s, t) => s + num(t.amount), 0);
        head = `<b>${m.trades.length} trades</b> on ${m.day}<br>` +
          `avg ${line({ shares, amount, price: amount / shares })}<br>` +
          m.trades.map(t => `<span class="mut">${line(t)}</span>`).join('<br>') + '<br>';
      }
      tip.innerHTML = head +
        `<span class="mut">close ${fmtMoney2(m.close)} · click to tie the lines here</span>`;
      const box = m.node.getBoundingClientRect(), host = body.getBoundingClientRect();
      tip.style.left = Math.max(4, Math.min(box.left - host.left - 60, host.width - 200)) + 'px';
      tip.style.top = (box.top - host.top - 8) + 'px';
      tip.classList.add('on');
    });
    m.node.addEventListener('pointerleave', () => tip.classList.remove('on'));
    m.node.addEventListener('click', e => {
      e.stopPropagation();   // else this bubbles to the svg's own click handler and immediately
                              // un-toggles what this just set — a marker always sits exactly on a
                              // trading day, so the two handlers would otherwise agree and fight
      DETAIL.alignDate = (DETAIL.alignDate === m.day) ? null : m.day;   // click again to reset
      renderDetail();
    });
  });
}

async function openDetail(d) {
  const dlg = document.getElementById('detail');
  document.getElementById('dtTitle').textContent = d.label || d.name;
  document.getElementById('dtSub').textContent = `${d.depot} · ${d.name}`;
  document.getElementById('dtVals').textContent = '';
  const body = document.getElementById('dtBody');
  body.innerHTML = '<div class="empty">loading…</div>';
  if (!dlg.open) dlg.showModal();

  // extras always starts with just the real benchmark — a fresh chart shows what it always has,
  // and isDefaultBench keeps it on the fast in-memory BENCH path rather than a fetch
  DETAIL = { d, series: await loadSeries(seriesKey(d)), alignDate: null,
             range: (DETAIL && DETAIL.range) || 'buy', customRange: null,
             extras: [{ isDefaultBench: true }] };
  renderDetail();
}

// The same popup, opened from a sector's own label on the map instead of one position's tile —
// its "series" is portfolioSeries' time-weighted return index, scoped to just this sector's
// positions (see the model's own doc comment on `filter`), so the chart reads exactly as if every
// holding in the sector had been one instrument all along. `members` is the sector's own position
// list the map already built (bySector.get(name)) — reused here only for the subtitle's count and
// for a firstActivity fallback, since a synthetic d has no single trade to fall back to otherwise.
async function openSectorDetail(name, members) {
  const dlg = document.getElementById('detail');
  const count = `${members.length} position${members.length === 1 ? '' : 's'}`;
  document.getElementById('dtTitle').textContent = name;
  document.getElementById('dtSub').textContent = count;         // replaced by renderDetail below,
  document.getElementById('dtVals').textContent = '';           // same as openDetail's own initial
  const body = document.getElementById('dtBody');                // values — just the loading flash
  body.innerHTML = '<div class="empty">loading…</div>';
  if (!dlg.open) dlg.showModal();

  // Every member gets its own comparison line alongside the sector's blended one, the same shape
  // a hand-picked "+ compare" entry is (label/identifier/series) — so the sector chart doubles as
  // "each of these stocks, on the one chart" rather than only the basket's own combined line.
  // Fetched in parallel (loadSeries caches per instrument, so nothing already open pays for this twice)
  // and simply left out for anything with no price history, same as any other line here would be.
  const memberSeries = (await Promise.all(members.map(async m => {
    const series = await loadSeries(seriesKey(m));
    // firstActivity: when this member was actually first bought — drawDetail uses it to cross
    // this line over the sector's own at that date and to dash the stretch before it
    return series ? { label: m.label, identifier: m.identifier, series, firstActivity: m.firstActivity } : null;
  }))).filter(Boolean);
  // renderDetail always rewrites dtSub to "<d.depot> · 0 % at <anchor>" once the chart is
  // drawn (see subAt) — same as it does for a real position — so the position count belongs in
  // d.depot, not in a one-off dtSub assignment that render would just overwrite anyway.
  const d = {
    label: name, name, depot: count, identifier: SECTOR_ID,
    firstActivity: members.reduce((t, m) =>
      (m.firstActivity && (!t || m.firstActivity < t)) ? m.firstActivity : t, ''),
    // rangeStartFor's own "all" case for a basket line — see there — since the sector's own
    // series can't start before it was first held, "all" needs a different, earlier floor: the
    // earliest date any member has real price data for, not just when the sector itself formed.
    earliestMemberDate: memberSeries.reduce((t, m) =>
      (m.series.rows.length && (!t || m.series.rows[0].date < t)) ? m.series.rows[0].date : t, ''),
  };
  DETAIL = { d, series: await portfolioSeries(m => sectorOf(m) === name, 'sector:' + name),
             alignDate: null, range: (DETAIL && DETAIL.range) || 'buy', customRange: null,
             extras: [{ isDefaultBench: true }, ...memberSeries] };
  renderDetail();
}

document.getElementById('dtRange').addEventListener('click', e => {
  const btn = e.target.closest('button[data-range]');
  if (!btn || !DETAIL) return;
  DETAIL.range = btn.dataset.range;
  DETAIL.customRange = null;   // a preset button is the escape hatch out of a drag-selected zoom
  renderDetail();
});
document.getElementById('volaDownside').addEventListener('change', e => {
  VOLA_DOWNSIDE = e.target.checked;
  if (DETAIL) renderDetail();
});
document.getElementById('logScale').addEventListener('change', e => {
  LOG_SCALE = e.target.checked;
  if (DETAIL) renderDetail();
});
const addCompareBtn = document.getElementById('dtAddCompare');
addCompareBtn.addEventListener('click', () => {
  if (!DETAIL) return;
  openStockPicker(addCompareBtn, { showAll: true }, async val => {
    if (val === PORTFOLIO_ID) {
      DETAIL.extras.push({ label: 'Portfolio', identifier: PORTFOLIO_ID, series: await portfolioSeries() });
      renderDetail();
      return;
    }
    if (val === ALL_ID) {
      // Every comparison there is, drawn at once. It *replaces* the set rather than adding to it,
      // since picking it twice would otherwise draw everything a second time — and it leaves out
      // the position being viewed, which is already the chart's own line. Anything with no series
      // to load is simply absent; the chart is open and there is nowhere to report it but the
      // console. Every load is cached, so a second [All] on another position is instant.
      const cands = benchmarkCandidates().filter(c => c.identifier !== DETAIL.d.identifier);
      const [pf, ...sers] = await Promise.all(
        [portfolioSeries(), ...cands.map(c => loadSeries(seriesKey(c)))]);
      DETAIL.extras = [{ label: 'Portfolio', identifier: PORTFOLIO_ID, series: pf }].concat(
        cands.map((c, i) => sers[i] && { label: c.label, identifier: c.identifier, series: sers[i] })
             .filter(Boolean));
      renderDetail();
      return;
    }
    const cand = benchmarkCandidates().find(c => c.identifier === val);
    if (!cand) return;
    const ser = await loadSeries(seriesKey(cand));
    if (!ser) return;   // the chart is already open; nowhere to report "no data" but the console
    DETAIL.extras.push({ label: cand.label, identifier: cand.identifier, series: ser });
    renderDetail();
  });
});
document.getElementById('dtClose').addEventListener('click',
  () => document.getElementById('detail').close());
document.getElementById('detail').addEventListener('click', e => {
  if (e.target.id === 'detail') e.target.close();      // click the backdrop
});

/* ---------- views + controls ---------- */
let SHOW_TOKEN = 0;
/* ---------- the Chart tab ----------
   Four lines over the range picked, in euros on one axis: the money put in (net, a step line),
   what the portfolio was worth, — grey — the same money in the benchmark, and the gain (value less
   money put in, a loss drawn as 0). The figures are moneySeries' (model); this only draws them and
   answers the hover with that day's. */
const MONEY = { w: 900, h: 520, l: 78, r: 14, t: 12, b: 28 };
const MONEY_LINES = [
  { key: 'cost', label: 'Money put in', cls: 'mc-cost' },
  { key: 'value', label: 'Portfolio value', cls: 'mc-value' },
  { key: 'bench', label: () => `Same money in ${BENCH_LABEL}`, cls: 'mc-bench' },
  { key: 'gain', label: 'Gain (a loss as 0)', cls: 'mc-gain' },
];

// about `count` round steps across [lo, hi]: 1, 2 or 5 times a power of ten
function niceTicks(lo, hi, count = 6) {
  const raw = (hi - lo) / count || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(v);
  return out;
}

// date ticks on round boundaries — years, quarters, months or weeks, the finest that leaves ≤ 10
function dateTicks(from, to) {
  const t0 = Date.parse(from), t1 = Date.parse(to);
  const steps = [[0, 1, 'week'], [1, 0, 'month'], [3, 0, 'quarter'], [12, 0, 'year'], [24, 0, '2y'], [60, 0, '5y']];
  for (const [months, weeks] of steps) {
    const ticks = [];
    const d = new Date(from + 'T00:00:00Z');
    if (weeks) d.setUTCDate(d.getUTCDate() + (8 - d.getUTCDay()) % 7);        // next Monday
    else { d.setUTCDate(1); d.setUTCMonth(Math.ceil(d.getUTCMonth() / months) * months);
           if (Date.parse(d.toISOString()) < t0) d.setUTCMonth(d.getUTCMonth() + months); }
    for (; d.getTime() <= t1; weeks ? d.setUTCDate(d.getUTCDate() + 7) : d.setUTCMonth(d.getUTCMonth() + months))
      if (d.getTime() >= t0) ticks.push(d.toISOString().slice(0, 10));
    if (ticks.length <= 10) return { ticks, months };
  }
  return { ticks: [], months: 12 };
}

function renderMoneyChart({ rows, benchEmptied, failed = [] }) {
  const svg = document.getElementById('moneySvg');
  const tip = document.getElementById('moneyTip');
  const note = document.getElementById('moneyNote');
  const label = l => typeof l.label === 'function' ? l.label() : l.label;
  rows.forEach(row => { row.gain = Math.max(0, row.value - row.cost); });
  document.getElementById('moneyLegend').innerHTML = MONEY_LINES.map(l =>
    `<span class="mcitem"><i class="${l.cls}"></i>${label(l)}</span>`).join('');
  const notes = [
    failed.length ? `Prices could not be loaded for ${failed.join(', ')} — left out of the value; switch tabs or reload to try again.` : '',
    benchEmptied ? `A sale took out more than the ${BENCH_LABEL} position was worth then; it stays at zero from there.` : '',
  ].filter(Boolean);
  note.hidden = !notes.length;
  note.textContent = notes.join(' ');
  if (rows.length < 2) {
    svg.innerHTML = `<text x="${MONEY.w / 2}" y="${MONEY.h / 2}" text-anchor="middle" class="mc-axis">Nothing held in this range</text>`;
    svg.onpointermove = svg.onpointerleave = null;
    return;
  }

  const { w, h, l, r, t, b } = MONEY;
  const t0 = Date.parse(rows[0].date), t1 = Date.parse(rows[rows.length - 1].date);
  const vals = rows.flatMap(x => [x.cost, x.value, x.bench, x.gain]).filter(Number.isFinite);
  let lo = Math.min(0, ...vals), hi = Math.max(...vals);
  if (hi === lo) hi = lo + 1;
  const yt = niceTicks(lo, hi);
  lo = Math.min(lo, yt[0]); hi = Math.max(hi, yt[yt.length - 1]);
  const x = d => l + (Date.parse(d) - t0) / Math.max(1, t1 - t0) * (w - l - r);
  const y = v => t + (hi - v) / (hi - lo) * (h - t - b);

  const line = (key, step) => {
    let d = '', prevY = null;
    rows.forEach(row => {
      const v = row[key];
      if (!Number.isFinite(v)) { prevY = null; return; }
      const X = x(row.date).toFixed(1), Y = y(v).toFixed(1);
      if (prevY === null) d += `M${X} ${Y}`;
      else d += step ? ` H${X} V${Y}` : ` L${X} ${Y}`;
      prevY = Y;
    });
    return d;
  };
  const { ticks: xt, months } = dateTicks(rows[0].date, rows[rows.length - 1].date);
  const xLabel = d => months >= 12 ? d.slice(0, 4)
    : months ? `${d.slice(5, 7)}/${d.slice(2, 4)}` : `${d.slice(8, 10)}.${d.slice(5, 7)}.`;

  svg.innerHTML =
    yt.map(v => `<line class="mc-grid${v === 0 ? ' zero' : ''}" x1="${l}" x2="${w - r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>` +
      `<text class="mc-axis" x="${l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${fmtMoney(v)}</text>`).join('') +
    xt.map(d => `<line class="mc-grid" x1="${x(d).toFixed(1)}" x2="${x(d).toFixed(1)}" y1="${t}" y2="${h - b}"/>` +
      `<text class="mc-axis" x="${x(d).toFixed(1)}" y="${h - b + 18}" text-anchor="middle">${xLabel(d)}</text>`).join('') +
    `<path class="mc-bench" d="${line('bench')}"/>` +
    `<path class="mc-cost" d="${line('cost', true)}"/>` +
    `<path class="mc-value" d="${line('value')}"/>` +
    `<path class="mc-gain" d="${line('gain')}"/>` +
    `<line class="mc-cursor" id="moneyCursor" y1="${t}" y2="${h - b}" visibility="hidden"/>`;

  // hover: the nearest day's three figures, and a vertical line on it
  const cursor = svg.querySelector('#moneyCursor');
  const wrapEl = svg.closest('.chartwrap');
  svg.onpointermove = e => {
    const box = svg.getBoundingClientRect();
    const vx = (e.clientX - box.left) / box.width * w;
    const at = t0 + (vx - l) / (w - l - r) * (t1 - t0);
    let i = rows.findIndex(row => Date.parse(row.date) >= at);
    if (i < 0) i = rows.length - 1;
    if (i > 0 && at - Date.parse(rows[i - 1].date) < Date.parse(rows[i].date) - at) i--;
    const row = rows[i];
    cursor.setAttribute('x1', x(row.date)); cursor.setAttribute('x2', x(row.date));
    cursor.setAttribute('visibility', 'visible');
    const gain = row.value - row.cost;
    tip.innerHTML = `<div class="t">${deDate(row.date)}</div>` +
      tipRow('Portfolio value', fmtMoney2(row.value)) +
      tipRow('Money put in', fmtMoney2(row.cost)) +
      tipRow('Gain', fmtMoney2(gain), posNeg(gain)) +
      // relative to the money put in, as the gain itself is
      (row.cost > 0 ? tipRow('Gain %', fmtPct(gain / row.cost * 100), posNeg(gain)) : '') +
      (Number.isFinite(row.bench)
        ? tipRow(`Same money in ${BENCH_LABEL}`, fmtMoney2(row.bench)) +
          tipRow(`vs. ${BENCH_LABEL}`, fmtMoney2(row.value - row.bench), posNeg(row.value - row.bench))
        : '');
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  };
  svg.onpointerleave = () => { tip.classList.remove('on'); cursor.setAttribute('visibility', 'hidden'); };
}

const SEG_BUTTONS = { map: 'btnMap', pie: 'btnPie', chart: 'btnChart', positions: 'btnPositions', trades: 'btnTrades',
                      watch: 'btnWatch', config: 'btnConfig' };
async function show(view) {
  VIEW = view;
  STOPS = null;                          // re-read the theme once, not once per tile
  for (const [v, id] of Object.entries(SEG_BUTTONS)) {
    const btn = document.getElementById(id);
    btn.classList.toggle('on', view === v);
    btn.setAttribute('aria-pressed', view === v);
  }
  const isChart = view === 'map' || view === 'pie';
  // the positions table also has a use for the range picker (see renderMeta) even though it isn't
  // a "chart" — chartBody (the map/pie svg) stays gated to isChart alone, only the range controls
  // themselves widen to cover it too
  const rangeUsable = isChart || view === 'chart' || view === 'positions';
  document.getElementById('chartBody').hidden = !isChart;
  document.getElementById('moneyChart').hidden = view !== 'chart';
  document.getElementById('moneyTip').classList.remove('on');
  document.getElementById('keyPie').hidden = view !== 'pie';
  document.getElementById('keyMap').hidden = view !== 'map';
  // greyed, not hidden: the bar keeps its layout across views, and the range picked stays in sight
  // as what the map will show again — just not editable from a view it does not apply to
  document.getElementById('asOfWrap').classList.toggle('inactive', !rangeUsable);
  document.getElementById('positionsCard').hidden = view !== 'positions';
  document.getElementById('closedPositionsCard').hidden = view !== 'positions';
  document.getElementById('tradesCard').hidden = view !== 'trades';
  document.getElementById('watchCard').hidden = view !== 'watch';
  document.getElementById('gameTrade').hidden = view !== 'trades' || !GAME_TRADE;
  document.getElementById('notesCard').hidden = view !== 'trades' || !NOTES_SHOWN;
  document.getElementById('publicCard').hidden = view !== 'watch' || !PUBLIC_COUNT;
  document.getElementById('configCard').hidden = view !== 'config';
  document.getElementById('tip').classList.remove('on');
  // as-of reconstruction exists for the map, the pie, and (partially — see renderMeta) the
  // positions table — disable the actual controls (not just the hidden wrapper) so they can't be
  // triggered by a stray focus/keypress on the other frames
  ['asOfDate', 'asFromDate', 'asOfDayBack', 'asOfDayFwd', 'asOfClear',
   ...RANGE_PRESETS.map(p => p.id)].forEach(id => {
    document.getElementById(id).disabled = !rangeUsable;
  });
  document.getElementById('asOfStep').tabIndex = rangeUsable ? 0 : -1;
  if (view === 'pie') document.getElementById('closedWrap').hidden = true;
  const renderToken = ++SHOW_TOKEN;
  try {
    if (view === 'trades') {
      renderTrades();
    } else if (view === 'watch') {
      renderWatch();
    } else if (view === 'chart') {
      const to = AS_OF || TODAY;
      const data = await moneySeries(AS_FROM, to, AS_OF ? null : ITEMS.reduce((t, d) => t + d.cur, 0));
      if (renderToken !== SHOW_TOKEN) return;
      renderMoneyChart(data);
    } else if (view === 'positions') {
      // most of the table's own numbers are always live (see renderMeta) — only Start value and
      // what it feeds (Unrealised, Return) reconstruct, and only need computeAsOf's own `pur` —
      // the same rebased-lots figure the map/pie's own "Value on X"/"Purchase value" already is:
      // whatever was already held before the range started counts from its value then, whatever
      // was bought or sold since counts from what it actually cost, not from valueAtFrom's "as if
      // bought today's size back then" — so this skips computeAsOfRealized entirely too (nothing
      // here reads relPre).
      START_VALUE_MAP = AS_FROM
        ? new Map((await computeAsOf(TODAY, AS_FROM)).items.map(x => [x.identifier, x.pur]))
        : new Map();
      if (renderToken !== SHOW_TOKEN) return;   // a newer date/view was picked meanwhile
      renderMeta(ITEMS, CLOSED);
    } else if (view === 'pie') {
      if (AS_OF || AS_FROM) {
        const to = AS_OF || TODAY;
        const [snap, real] = await Promise.all([computeAsOf(to, AS_FROM), computeAsOfRealized(to, AS_FROM)]);
        if (renderToken !== SHOW_TOKEN) return;
        // real.open, not real.closed: the live pie only ever draws ITEMS (still-held positions),
        // so the reconstruction matches it by only merging realised figures onto positions
        // computeAsOf itself still counts as held on `to`.
        renderPie(withRealised(snap.items, real), { ...snap, date: to });
      } else {
        renderPie(ITEMS);
      }
    } else if (AS_OF || AS_FROM) {
      const to = AS_OF || TODAY;
      // the "All" switch needs the range's sales too; without it the map never reads them
      const [snap, real] = await Promise.all([computeAsOf(to, AS_FROM),
        ALL_TRADES ? computeAsOfRealized(to, AS_FROM) : null]);
      if (renderToken !== SHOW_TOKEN) return;           // a newer date/view was picked meanwhile
      renderMap(real ? withRealised(snap.items, real) : snap.items, { ...snap, date: to });
    } else {
      renderMap(ITEMS);
    }
    await refreshHeader();
    if (renderToken !== SHOW_TOKEN) return;              // a newer date/view raced us here too
  } catch (err) {
    document.getElementById('err').textContent =
      'chart error: ' + (err && err.message ? err.message + ' | ' : '') + (err && err.stack || err);
    document.getElementById('loader').hidden = false;
  }
}

// A reconstruction's held positions with the same range's sales merged in (computeAsOfRealized's
// `open` — only positions still held on its end date, as the live map and pie only draw ITEMS),
// carrying what the live ITEMS carry for the tooltips' sale rows; and with the "All" switch on,
// those sales folded into each gain as well (see addRealised). Copies — computeAsOf's items are
// cached, and must not take a gain that belongs to one setting of the switch.
function withRealised(items, real) {
  const realByKey = new Map(real.open.map(r => [r.identifier, r]));
  return items.map(d => {
    const r = realByKey.get(d.identifier);
    if (!r) return { ...d, rel: 0, relPre: 0, soldShares: 0, lastSell: '', sellCount: 0, sellPrice: NaN, split: 1 };
    // `rel` is post-tax, matching what live ITEMS carry (see build()'s `d.relPre = d.rel +
    // d.taxSell`) — the pie's own wedge geometry is keyed off `rel`, not `relPre`.
    return addRealised({ ...d, rel: r.relPre - r.taxSell, relPre: r.relPre, soldShares: r.soldShares,
        lastSell: r.lastSell, sellCount: r.sellCount, sellPrice: r.sellPrice, split: r.split },
      MODE === 'rel' ? (Number.isFinite(r.alpha) ? r.alpha : 0) : r.relPre, r.invested);
  });
}

document.getElementById('relMode').addEventListener('change', e => {
  MODE = e.target.checked ? 'rel' : 'abs';
  applyMode(ITEMS); applyMode(CLOSED);
  redrawEverything();
});
document.getElementById('allMode').addEventListener('change', e => {
  ALL_TRADES = e.target.checked;
  applyMode(ITEMS); applyMode(CLOSED);
  redrawEverything();
});
document.getElementById('btnPie').addEventListener('click', () => show('pie'));
document.getElementById('btnMap').addEventListener('click', () => show('map'));
document.getElementById('btnChart').addEventListener('click', () => show('chart'));
document.getElementById('btnPositions').addEventListener('click', () => show('positions'));
document.getElementById('btnTrades').addEventListener('click', () => show('trades'));
document.getElementById('btnWatch').addEventListener('click', () => show('watch'));
document.getElementById('btnConfig').addEventListener('click', () => show('config'));
const TODAY = new Date().toISOString().slice(0, 10);
const isWeekend = dateStr => [0, 6].includes(new Date(dateStr + 'T00:00:00Z').getUTCDay());

// The two pickers are one range, so neither is written on its own: every handler sets AS_FROM /
// AS_OF and then calls this, which is the single place that decides what the two fields, their
// bounds and their clear buttons should say. That keeps the impossible states off the screen —
// a start after the end, or a ✕ offering to clear something already clear.
//
// Both ends read as a real date when nothing is picked, rather than one of them going blank: the
// range starts life at the timelineStart setting → today, which is the widest window the page
// has data for. Null is still how "at the default" is stored — AS_FROM null means "at or before
// timelineStart", AS_OF null means "today" — so the cheap whole-history path is what runs until
// the user actually narrows the window.
//
// The quick-range buttons are shorthand for the start field, not a mode beside it, so nothing
// remembers which one was pressed: whichever preset's date matches what the field now holds is
// the one that lights up, and a hand-picked date that matches none of them lights none. That way
// typing a date, scrubbing the end, and clicking a button all leave the group telling the truth.
function syncAsOfControls() {
  if (AS_SPAN) AS_FROM = presetStart(AS_SPAN);    // a span re-measures itself off the end
  const from = document.getElementById('asFromDate'), to = document.getElementById('asOfDate');
  from.value = AS_FROM || TIMELINE_START;              // read now: load() has resolved it by here
  to.value = AS_OF || TODAY;
  from.min = TIMELINE_START;
  from.max = prevWeekday(AS_OF || TODAY);              // a start *at* the end is not a window
  // only a hand-picked start floors the end; a span's start gets out of the way by following it
  to.min = (!AS_SPAN && AS_FROM) ? AS_FROM : TIMELINE_START;
  to.max = TODAY;
  RANGE_PRESETS.forEach(p => {
    const btn = document.getElementById(p.id);
    btn.classList.toggle('on', p === AS_SPAN);
    btn.setAttribute('aria-pressed', p === AS_SPAN);
    btn.title = `${p.title} — from ${presetStart(p) || TIMELINE_START}`;
  });
  const unit = rangeUnit();
  document.getElementById('asOfDayBack').setAttribute('aria-label', `Previous ${unit}`);
  document.getElementById('asOfDayFwd').setAttribute('aria-label', `Next ${unit}`);
  document.getElementById('asOfStep').title =
    `Slide the whole range by one ${unit} · ← → a day · ↓ ↑ a month · PgDn/PgUp a year ` +
    `(back on ← ↓ PgDn, forward on → ↑ PgUp)`;
  document.getElementById('asOfClear').hidden = !AS_OF;
  saveRangeState();
}

// Buttons get none of the browser's native reload memory a checkbox gets (see MODE below), so the
// map's range is persisted by hand. A span is saved by name, not by the dates it currently resolves
// to — restoring it re-measures off the new "now" the same way a click does, rather than freezing
// what "one day back" meant at save time. A hand-picked start with no matching span has no name to
// save, so its raw date goes instead.
const RANGE_STATE_KEY = 'portfolioviz.range';
function saveRangeState() {
  try {
    localStorage.setItem(RANGE_STATE_KEY, JSON.stringify(
      { spanKey: AS_SPAN ? AS_SPAN.key : null, asOf: AS_OF, asFrom: AS_SPAN ? null : AS_FROM }));
  } catch { /* private browsing, storage disabled — the range just won't survive a reload */ }
}
function restoreRangeState() {
  try {
    const saved = JSON.parse(localStorage.getItem(RANGE_STATE_KEY));
    if (!saved) return;
    AS_OF = saved.asOf || null;
    AS_SPAN = saved.spanKey ? (RANGE_PRESETS.find(p => p.key === saved.spanKey) || RANGE_PRESETS[0])
                            : null;
    if (!AS_SPAN) AS_FROM = saved.asFrom || null;
  } catch { /* malformed or inaccessible — fall back to the page's own defaults */ }
}

// `iso` moved by whole months and then days, in UTC. setUTCMonth alone overflows FORWARD past the
// target month when the current day doesn't exist there (Mar 31 − 1mo would land on Mar 3, not
// Feb) — clamping to that month's last day instead is what "a month back" actually means.
function shiftDate(iso, months, days) {
  const d = new Date(iso + 'T00:00:00Z');
  if (months) {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, lastDay));
  }
  if (days) d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
// A market has no close on a weekend, so a start date landing on one would silently be read as
// the previous Friday anyway. Say so in the field rather than letting the two disagree.
const weekdayAtOrBefore = iso => isWeekend(iso) ? prevWeekday(iso) : iso;
const weekdayAtOrAfter = iso => isWeekend(iso) ? nextWeekday(iso) : iso;
// One weekday back — the newest start that still leaves a window with a day in it — and its
// mirror. Which of the two a stray weekend uses depends on where the edit was heading: snapping
// backwards is right for a date arrived at going back, and pins the field for one going forward.
const prevWeekday = iso => weekdayAtOrBefore(shiftDate(iso, 0, -1));
const nextWeekday = iso => weekdayAtOrAfter(shiftDate(iso, 0, 1));
const weekdaySnap = (iso, forward) => forward ? weekdayAtOrAfter(iso) : weekdayAtOrBefore(iso);

// The quick-range buttons, in the order they sit on the bar. Each is a span measured back from
// whatever the *end* currently says, not from today, so moving the end and clicking again
// re-measures the same window from there.
// One row per button on the bar, in the order they sit there. Three fields, because a range and
// the step that slides it are not always the same thing:
//   from  places the start, given wherever the end now is — null for "the whole history"
//   step  the [months, days] one ◀ ▶ click slides the window by
//   unit  what that step is called, for the buttons' tooltip and aria-labels
// For a fixed span the two agree, and one click lands on the neighbouring window. "Year to date"
// is the one that needs them apart: its start is a date on the calendar rather than a distance
// back, and stepping it by a year is what gives you the same stretch of the year before.
const RANGE_PRESETS = [
  { id: 'rngAll', key: 'all', unit: 'day', title: 'The whole history',
    from: null, step: [0, 1] },
  { id: 'rng5y', key: '5y', unit: '5 years', title: 'Five years back from the end date',
    from: to => shiftDate(to, -60, 0), step: [60, 0] },
  { id: 'rng3y', key: '3y', unit: '3 years', title: 'Three years back from the end date',
    from: to => shiftDate(to, -36, 0), step: [36, 0] },
  { id: 'rngY', key: '1y', unit: 'year', title: 'One year back from the end date',
    from: to => shiftDate(to, -12, 0), step: [12, 0] },
  // 1 January is never a trading day, so the basis lands on the previous year's last close —
  // which is what year-to-date should measure from, or the first session of January is missed
  { id: 'rngYtd', key: 'ytd', unit: 'year', title: 'From 1 January of the end date\'s year',
    from: to => to.slice(0, 4) + '-01-01', step: [12, 0] },
  { id: 'rng6m', key: '6m', unit: '6 months', title: 'Six months back from the end date',
    from: to => shiftDate(to, -6, 0), step: [6, 0] },
  { id: 'rng3m', key: '3m', unit: '3 months', title: 'Three months back from the end date',
    from: to => shiftDate(to, -3, 0), step: [3, 0] },
  { id: 'rngM', key: '1m', unit: 'month', title: 'One month back from the end date',
    from: to => shiftDate(to, -1, 0), step: [1, 0] },
  { id: 'rngW', key: '1w', unit: 'week', title: 'One week back from the end date',
    from: to => shiftDate(to, 0, -7), step: [0, 7] },
  { id: 'rngD', key: '1d', unit: 'day', title: 'One day back from the end date',
    from: to => shiftDate(to, 0, -1), step: [0, 1] },
];
const DAY = [0, 1];                  // a hand-picked window has no named width; it slides by a day
const rangeStep = () => (AS_SPAN && AS_SPAN.step) || DAY;
const rangeUnit = () => (AS_SPAN && AS_SPAN.unit) || 'day';

// Which quick range is in force, or null when the start was picked by hand. A preset is a
// *relationship* to the end date rather than a one-off assignment — move the end and a week still
// means a week, re-measured from wherever the end now sits — so it has to outlive the click that
// set it. Picking a date in the From field drops it, unless that date happens to be exactly what
// some preset would have set, in which case it is adopted and the highlight tells the truth.
let AS_SPAN = RANGE_PRESETS[0];      // "All": the whole history, which is also the page's default

// What a preset would set the start to, given where the end is now. Null means the whole history —
// which is what "All" is, and equally what a span reaching back past timelineStart collapses to.
function presetStart(p) {
  if (!p || !p.from) return null;
  const to = AS_OF || TODAY;
  const at = clampDate(weekdayAtOrBefore(p.from(to)), TIMELINE_START, prevWeekday(to));
  return at > TIMELINE_START ? at : null;
}

// A native date field's segment spinners wrap inside the segment and ignore min/max entirely:
// stepping the day down from the 1st lands on the 31st of the same month, which can easily fall
// outside the window the picker allows. So an out-of-bounds value is clamped, never rejected —
// rejecting it would leave the field showing whatever the default renders as, which is the far end
// of the range, and a step of one day would look like a jump of seven years.
const clampDate = (v, lo, hi) => !v ? null : v < lo ? lo : v > hi ? hi : v;

document.getElementById('asFromDate').addEventListener('change', e => {
  // A start on a Saturday or Sunday is measured from a weekday close regardless — every figure
  // here reads the last close at or before it — so snap the field to a real trading day rather
  // than showing a date no market ever traded on. (A market *holiday* still reads back the same
  // way, but the calendar to detect one is per-exchange and this page has no single answer, so
  // those dates stay as typed.)
  //
  // Which way it snaps has to follow the edit. A native date field's segment spinners report no
  // direction, so infer it from the date the field was already showing: stepping the day up from a
  // Friday means Monday, stepping down means Thursday. Always snapping backwards pins the field —
  // every press forward lands on Saturday and bounces straight back to the Friday it came from,
  // so the date can never be walked past a weekend at all.
  const forward = e.target.value > (AS_FROM || TIMELINE_START);
  const snapped = weekdaySnap(clampDate(e.target.value, TIMELINE_START, TODAY) || '', forward);
  // clamped down to timelineStart is exactly what "the whole history" means, so it reads as null
  const v = clampDate(snapped, TIMELINE_START, prevWeekday(AS_OF || TODAY));
  AS_FROM = (v && v > TIMELINE_START) ? v : null;
  // a hand-picked date that lands exactly where a preset would is that preset, so the buttons
  // never show a window as unnamed when it has a perfectly good name
  AS_SPAN = RANGE_PRESETS.find(q => presetStart(q) === AS_FROM) || null;
  syncAsOfControls();
  if (isChartView()) show(VIEW);
});
RANGE_PRESETS.forEach(p => document.getElementById(p.id).addEventListener('click', () => {
  AS_SPAN = p;                                         // syncAsOfControls derives AS_FROM from it
  syncAsOfControls();
  if (isChartView()) show(VIEW);
}));
document.getElementById('asOfDate').addEventListener('change', e => {
  // same clamp, same reason — and picking today is the same as clearing, no point re-deriving
  // what is already live. The floor is timelineStart rather than the start date: letting the end
  // land on or before the start is how the range is deliberately given up, handled just below.
  const v = clampDate(e.target.value, TIMELINE_START, TODAY);
  AS_OF = (v && v !== TODAY) ? v : null;
  if (AS_FROM && AS_FROM >= (AS_OF || TODAY)) AS_FROM = null;   // the end moved past the start
  syncAsOfControls();
  if (isChartView()) show(VIEW);
});
document.getElementById('asOfClear').addEventListener('click', () => {
  AS_OF = null;
  syncAsOfControls();
  if (isChartView()) show(VIEW);
});

// Scrubbing: Date's own setDate/setMonth carry overflow for us (Jan 31 + 1 day = Feb 1, no
// manual day/month-length bookkeeping needed). The value updates immediately on every step for
// a responsive field; the actual re-render is debounced, so holding a key doesn't fire a burst
// of chart rebuilds while scrubbing fast.
// read at call time, never cached: this runs at parse time, before the settings' fetch (in the
// startup chain, far below) has resolved TIMELINE_START to its real value
let asOfRenderTimer = null;
function shiftAsOf(days, months) {
  const to0 = AS_OF || TODAY;
  const base = new Date(shiftDate(to0, months, days) + 'T00:00:00Z');

  // a market has no data on a weekend; land on the nearest workday in the direction we were
  // already stepping, so "back a day" from Monday reaches Friday rather than bouncing to Sunday
  const dir = Math.sign(days) || Math.sign(months) || 1;
  while (isWeekend(base.toISOString().slice(0, 10))) base.setUTCDate(base.getUTCDate() + dir);

  let iso = base.toISOString().slice(0, 10);
  if (iso > TODAY) iso = TODAY;
  if (iso < TIMELINE_START) iso = TIMELINE_START;
  // The whole window slides, not just its end. A span's start re-derives itself off the end in
  // syncAsOfControls, so only a hand-picked one is carried here — and carrying it by the gap in
  // whole days, rather than by re-applying the step, holds the width exactly through whatever
  // clamping the end just went through. It is deliberately not snapped to a weekday the way a
  // span's start is: a span recomputes from the end each time and so cannot drift, while a
  // repeatedly snapped gap would widen the window a little on every press.
  let from = AS_FROM;
  if (!AS_SPAN && AS_FROM) {
    const gap = (Date.parse(to0) - Date.parse(AS_FROM)) / 864e5;
    from = clampDate(shiftDate(iso, 0, -gap), TIMELINE_START, prevWeekday(iso));
    if (!(from > TIMELINE_START)) from = null;
    if (from && from >= iso) return;                   // no room left to slide into
  }
  AS_OF = iso === TODAY ? null : iso;
  if (!AS_SPAN) AS_FROM = from;
  syncAsOfControls();
  clearTimeout(asOfRenderTimer);
  asOfRenderTimer = setTimeout(() => { if (isChartView()) show(VIEW); }, 150);
}
// ◀ ▶ slide by the width of the range now showing, so one click lands on the neighbouring
// window with no overlap. The arrow keys keep their own fixed steps — they are how you move by a
// day while a year is selected — and go through the same slide.
const slideRange = dir => { const [months, days] = rangeStep(); shiftAsOf(days * dir, months * dir); };
document.getElementById('asOfDayBack').addEventListener('click', () => slideRange(-1));
document.getElementById('asOfDayFwd').addEventListener('click', () => slideRange(1));
// [days, months] per key. One direction rule across both axes: left and down go back, right and
// up go forward — up moves the range towards today the way it raises a value anywhere else.
const ASOF_KEYS = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowDown: [0, -1], ArrowUp: [0, 1],
  PageDown: [0, -12], PageUp: [0, 12],
};
// on document, not the scrub wrapper: works whether that control is focused, some unrelated
// button is, or nothing is focused at all. The native date input keeps its own arrow-key segment
// spinning — anything else editable (were one ever added) gets the same courtesy.
document.addEventListener('keydown', e => {
  if (!isChartView()) return;
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
  const step = ASOF_KEYS[e.key];
  if (!step) return;
  e.preventDefault();
  shiftAsOf(step[0], step[1]);
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (isChartView()) show(VIEW); });

/* ---------- startup ---------- */
// A browser restores a checkbox's ticked state across a reload on its own, independent of this
// script re-running — read it back before anything renders, so MODE starts in sync with what the
// page actually shows rather than at the model's 'abs' default under an already-ticked box.
MODE = document.getElementById('relMode').checked ? 'rel' : 'abs';
ALL_TRADES = document.getElementById('allMode').checked;
restoreRangeState();
loadLabelOverrides();
// ?view= opens that view once (the model has already read it into VIEW) — the Transactions tab
// reloads onto itself this way after a change. Taken back out of the address bar straight away,
// so a later reload, or the page opened from history, starts on the map as usual.
try {
  const q = new URLSearchParams(location.search);
  if (q.has('view')) {
    q.delete('view');
    history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
  }
} catch { /* no history API (the headless check) — nothing to tidy */ }

// ingest() builds the model; this draws it. Split so the model can be exercised without a DOM.
function load(...texts) {
  ingest(...texts);
  // renamed labels are a view-only concern (see LABEL_OVERRIDES) — applied here, right after the
  // model rebuilds ITEMS/CLOSED from the fresh CSVs, so every reader of d.label downstream sees
  // them rather than whatever the registry itself says
  applyLabelOverrides(ITEMS);
  applyLabelOverrides(CLOSED);
  applyLabelOverrides(UNPRICED);
  // headers are static markup, so this is wired once rather than after every render
  ['tbl', 'tblClosedPositions', 'tblTrades', 'tblWatch'].forEach(makeSortable);
  // the settings only ever change one thing a browser has no other way to pick up early: the date
  // pickers' own native floor — which syncAsOfControls writes, along with the rest of their state,
  // from the range as it now stands. (The mode switch's own text is fixed; see portfolioviz.html.)
  syncAsOfControls();
  renderMeta(ITEMS, CLOSED);
  show(VIEW);
}

// Three rounds. The portfolio is not knowable until the global settings (which name the default
// portfolio) is in hand, and the benchmark's own file is not knowable until the merged settings
// (which name the benchmark by ISIN) and the registry (which maps that ISIN to a file) are. Only
// the positions CSV is required; every other text may come back empty and ingest() copes.
// A required text that fails rejects with the status as its message and the server's own reason —
// the response body, e.g. "the database has no portfolios yet" — as its `detail`. A 401 is no
// failure: nobody is logged in, and the login page takes over.
const toLogin = () => {
  location.href = 'login.html?next=' + encodeURIComponent(location.pathname.split('/').pop() + location.search);
  return new Promise(() => {});                   // never settles: the page is going away
};
const get = (path, required) => !path ? Promise.resolve('')
  : fetch(path, { cache: 'no-store' })
      .then(r => r.status === 401 ? toLogin()
        : r.ok ? r.text() : (!required ? '' : r.text().catch(() => '')
        .then(detail => Promise.reject(Object.assign(new Error(r.status), { detail: detail.trim() })))))
      .catch(err => { if (required) throw err; return ''; });

Promise.all([get(CONFIG_PATH), get(INSTRUMENTS_PATH), get(PRICE_SOURCES_PATH), get(SECTOR_COLORS_PATH),
             get(LOGOS_PATH)])
  .then(([baseConfigText, ...rest]) => {
    resolvePortfolio(baseConfigText);
    renderPortfolioPicker();
    return get(PORTFOLIO_CONFIG_PATH()).then(portfolioText => [mergeConfig(baseConfigText, portfolioText), ...rest]);
  })
  .then(([configText, instrumentsText, sourcesText, sectorColorsText, logosText]) => Promise.all([
    configText, get(CSV_PATH(), true), get(TRADES_PATH()), instrumentsText, sourcesText,
    get(benchSeriesPath(configText, instrumentsText)), get(LATEST_PATH), get(CASH_PATH()), get(LIVE_PATH),
    sectorColorsText, logosText,
  ]))
  // sector colours and logos are a view concern (see SECTOR_COLOR_OVERRIDE, LOGOS) — applied here,
  // not threaded through ingest()'s own argument list, which stays exactly the nine the model expects
  .then(texts => {
    loadLogos(texts.pop());
    loadSectorColors(texts.pop());
    load(...texts);
    refreshManualTools();
    measureLogos();
  })
  .catch(err => {
    if (err && err.message === EMPTY_PORTFOLIO_MSG) { showEmptyPortfolio(); return; }
    // a 404 for a portfolio the server does not list is no failure: there is none of that name yet
    // (or none at all) — offer to pick or create one. Anything else gets the loader and its reason.
    if (err && err.message === '404') {
      PORTFOLIOS.then(list => list && !list.some(p => p.id === PORTFOLIO) ? showNoPortfolio(list) : showLoader(err));
      return;
    }
    showLoader(err);
  });

// The data could not be loaded, and it is not just a missing portfolio: say what failed, and offer
// the file picker.
function showLoader(err) {
  document.getElementById('loader').hidden = false;
  document.getElementById('csvPath').textContent = CSV_PATH();
  // the server said why: that, rather than the guesses
  if (err && err.detail) document.getElementById('loaderWhy').textContent = err.detail;
  if (err && err.message !== '404') document.getElementById('err').textContent = String(err && err.stack || err);
}

// The fallback when the positions can't be fetched: pick a positions CSV by hand. The settings
// and the other texts are simply absent — ingest() treats each missing text as empty (an
// empty table, or the built-in default settings), so the page comes up with no trades, names,
// benchmark or sectors, and the figures that need them are left out.
document.getElementById('file').addEventListener('change', e => {
  const f = e.target.files[0]; if (!f) return;
  f.text().then(t => load('', t))
    .catch(err => document.getElementById('err').textContent = String(err));
});

// The development machine's copy of the page gets a blue "PV dev" down the left edge, so it is
// never mistaken for the live one. Asked of server.py's /host route, since the browser reaches
// either through localhost or a proxy and cannot tell them apart; served any other way, the page
// keeps its plain title.
const DEV_HOST = 'maigold';
fetch('host', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
  .then(({ host }) => {
    if (String(host).toLowerCase().split('.')[0] !== DEV_HOST) return;
    const t = document.getElementById('vertTitle');
    t.textContent = 'PV dev';
    t.classList.add('dev');
  })
  .catch(() => { /* not server.py — nothing to mark */ });

// The portfolio picker above the Update button. The list comes from server.py's /portfolios route
// (one entry per portfolio in the database), so a page served any other way just hides it. Picking
// one reloads with ?portfolio= — PORTFOLIO is fixed for a page's lifetime, the same way the CSVs are,
// and the URL keeps the choice bookmarkable and lets two portfolios sit in two tabs. New portfolios
// are made on the Config tab (see createPortfolio), not here.
// `view` opens that tab there (once — see the ?view= handling), else the default one
const gotoPortfolio = (name, view) => {
  const q = new URLSearchParams(location.search);
  q.set('portfolio', name);
  if (view) q.set('view', view);
  location.search = q.toString();
};
// PORTFOLIOS is that list once it is in — or null, served without /portfolios — for whoever else
// needs to know which portfolios exist (see showNoPortfolio).
let PORTFOLIOS = Promise.resolve(null);
function renderPortfolioPicker() {
  const sel = document.getElementById('portfolioSel');
  document.getElementById('portfolioFolder').textContent = `id: ${PORTFOLIO}`;
  document.getElementById('portfolioLabel').value = PORTFOLIO;    // until /portfolios brings the label
  PORTFOLIOS = fetch('portfolios', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
    .then(list => {
      const me = list.find(p => p.id === PORTFOLIO);
      // a portfolio that does not exist gets no entry of its own — a blank one stands in, so the
      // first real pick is still a change; someone else's public one gets its own (see viewPublic)
      const blank = me ? [] : [Object.assign(document.createElement('option'), { value: '', textContent: '—' })];
      sel.replaceChildren(...blank, ...list.map(p => {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.label || p.id;
        return o;
      }));
      sel.value = me ? PORTFOLIO : '';
      sel.hidden = !list.length;
      renderOtherPortfolios(list);
      MY_PORTFOLIOS = list;
      showMakeDefault();
      if (!me) {
        PUBLIC.then(pub => { const p = pub.find(q => q.id === PORTFOLIO); if (p) viewPublic(p); });
        return list;
      }
      document.getElementById('portfolioLabel').value = me.label || PORTFOLIO;
      // every server.py that knows about portfolio types says one; none at all means the running
      // server predates this page — say so, rather than let "no type" read as either
      if (!('type' in me)) staleServer();
      else applyPortfolioType(me);
      return list;
    })
    .catch(() => { sel.hidden = true; return null; });
  sel.addEventListener('change', () => gotoPortfolio(sel.value));
}

// Other users' public portfolios (server.py's /public-portfolios): listed on the Watch tab under
// their owners, each a link to it. Opening one is viewing it — read only, on its map alone: the
// header picker names it "owner / label" in red, the tab buttons are gone, and so is Update (the
// server refuses all of it anyway; this only keeps the page from offering it).
const PUBLIC = fetch('public-portfolios', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : []).catch(() => []);
const publicName = p => `${p.owners.join(', ') || 'nobody'} / ${p.label || p.id}`;
let PUBLIC_COUNT = 0;                // show() shows the frame with the Watch tab only if there are any
function renderPublic() {
  PUBLIC.then(pub => {
    PUBLIC_COUNT = pub.length;
    document.getElementById('publicCard').hidden = VIEW !== 'watch' || !pub.length;
    const byOwner = new Map();
    pub.forEach(p => {
      const who = p.owners.join(', ') || 'nobody';
      byOwner.set(who, [...(byOwner.get(who) || []), p]);
    });
    document.getElementById('publicList').replaceChildren(...[...byOwner].sort(([a], [b]) => a.localeCompare(b))
      .map(([who, list]) => {
        const row = document.createElement('div');
        row.append(Object.assign(document.createElement('b'), { textContent: `${who}: ` }));
        list.forEach(p => {
          const a = Object.assign(document.createElement('a'), { href: '#', textContent: p.label || p.id,
                                                                title: `${p.type} portfolio ${p.id}` });
          a.addEventListener('click', e => { e.preventDefault(); gotoPortfolio(p.id, 'map'); });
          row.append(a);
        });
        return row;
      }));
  });
}
renderPublic();
let VIEWING = null;
function viewPublic(p) {
  VIEWING = p;
  const sel = document.getElementById('portfolioSel');
  const o = Object.assign(document.createElement('option'), { value: p.id, textContent: publicName(p) });
  sel.querySelector('option[value=""]')?.remove();
  sel.prepend(o);
  sel.value = p.id;
  sel.hidden = false;
  sel.classList.add('viewing');
  sel.title = 'Someone else\'s public portfolio — viewed, read only';
  // the map is all there is to see: no tabs at all (their row of buttons goes as a whole)
  document.getElementById('btnMap').closest('.seg').hidden = true;
  document.getElementById('btnUpdatePrices').hidden = true;
  if (VIEW !== 'map') show('map');
}

// A portfolio's type (which server.py reports): normal — a regular portfolio, every transaction
// editable, entered by hand or imported; game — no past to edit, only buying and selling now, at a
// live price under trading-rules.md (trade.py). That decides the Transactions tab: a normal one
// gets the imports, an Edit per row and the add row; a game only its "Trade now" row. server.py and
// the scripts refuse the others regardless, so hiding the tools here is a courtesy, not the guard.
// Unknown (no /portfolios to ask) shows neither.
let PORTFOLIO_TYPE = null;
const TYPE_TEXT = {
  normal: { note: () => '', tag: '· normal — regular portfolio, editable',
            create: 'Regular portfolio, editable',
            how: 'Add transactions by hand, import a Trade Republic export, or paste them as CSV, below.' },
  game:   { note: label => `${label} is a game: you cannot edit the past, only buy and sell now, at a live ` +
                           'price under the RULES.',
            tag: '· game — no edits, only buy and sell now',
            create: 'You cannot edit the past, only buy and sell now — starts with €10.000',
            how: 'It is a game: buy and sell now, below.' },
};
function applyPortfolioType(me) {
  PORTFOLIO_TYPE = TYPE_TEXT[me.type] ? me.type : 'game';
  const normal = PORTFOLIO_TYPE === 'normal', text = TYPE_TEXT[PORTFOLIO_TYPE];
  document.getElementById('txImport').hidden = !normal;
  document.getElementById('txAdd').hidden = !normal;
  document.getElementById('txAddRow').hidden = !normal;
  GAME_TRADE = !normal && me.write !== false;
  document.getElementById('gameTrade').hidden = VIEW !== 'trades' || !GAME_TRADE;
  const note = document.getElementById('txSourceNote');
  // the game note's "trading rules" is a link to them (see openRules), so it is built, not set as text
  const [before, after] = text.note(me.label || PORTFOLIO).split('RULES');
  note.replaceChildren(before);
  if (after !== undefined) {
    const a = Object.assign(document.createElement('a'), { href: '#', className: 'rulelink', textContent: 'trading rules' });
    a.addEventListener('click', e => { e.preventDefault(); openRules(); });
    note.append(a, after);
  }
  note.hidden = !note.textContent;
  // both need the portfolio, which is not known before this — a plain address only learns it from
  // the default setting, after the page's first requests
  renderNotes(me);
  renderTokens();
  // so are Public and the AI flag; only who may change the portfolio may switch them
  const pub = document.getElementById('publicFlag');
  pub.checked = !!me.public;
  pub.disabled = me.write === false;
  document.getElementById('publicRow').hidden = false;
  const level = aiLevel(me);
  ['aiRead', 'aiWrite'].forEach((id, i) => {
    const box = document.getElementById(id);
    box.checked = level > i;
    box.disabled = me.write === false;
  });
  document.getElementById('aiWriteRow').hidden = false;
  showTokenRow();
  // the edit column depends on this, and the list may already be drawn without it — the
  // watchlist's add and remove likewise
  WATCH_EDIT = me.write !== false;
  WATCH_DRAWN_FOR = null;
  // only once the data is in: drawn from an empty registry, the table would count as drawn, and
  // load()'s own draw — the one with the data — would be skipped
  if (VIEW === 'watch' && INSTRUMENTS.size) renderWatch();
  TRADES_DRAWN_FOR = null;
  if (VIEW === 'trades' && ITEMS.length) renderTrades();
  refreshManualTools();
  document.getElementById('portfolioType').textContent = text.tag;
  document.getElementById('emptyPortfolioHow').innerHTML = text.how;
}

// An agent's notes on this portfolio (server.py's /notes), under the Transactions tab: for a game —
// what its agent works by — or any portfolio that has some: strategy, memory and journal, the
// agent's, shown as they are. The brief — the owner's special instructions to it — is edited on the
// Config tab, under the AI checkbox. Every strategy version is kept:
// pick one, and what changed since the one before it (or any other) shows line by line.
let NOTES_SHOWN = false, NOTES_WRITE = false, NOTES_ME = null;
// AI access as a level — 0 none, 1 read-only, 2 read-write (an older server said true for any)
const aiLevel = me => me.ai === true ? 2 : +me.ai || 0;
function renderNotes(me) {
  NOTES_ME = me;
  NOTES_WRITE = me.write !== false;
  fetch(`notes?portfolio=${encodeURIComponent(PORTFOLIO)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null).catch(() => null)
    .then(n => {
      if (!n) return;
      // an agent's section, so only while an agent may work here: AI access read-write
      NOTES_SHOWN = aiLevel(me) >= 2 && (me.type === 'game' || !!(n.strategy || n.memory || n.journal.length));
      document.getElementById('notesCard').hidden = VIEW !== 'trades' || !NOTES_SHOWN;
      const brief = document.getElementById('noteBrief');
      brief.value = n.brief ? n.brief.text : '';
      brief.readOnly = !NOTES_WRITE;
      document.getElementById('noteBriefSave').hidden = !NOTES_WRITE;
      BRIEF_LOADED = true;
      showTokenRow();
      document.getElementById('noteMemory').textContent = n.memory ? n.memory.text : '';
      document.getElementById('noteMemoryMeta').textContent = n.memory ? `· the agent's · saved ${stamp(n.memory.updated)}` : "· the agent's";
      document.getElementById('noteJournal').replaceChildren(...n.journal.slice().reverse().map(j => {
        const div = document.createElement('div');
        div.append(Object.assign(document.createElement('time'), { textContent: stamp(j.at) }), j.text.trim());
        return div;
      }));
      if (!n.journal.length) document.getElementById('noteJournal').textContent = '—';
      showStrategy(n.strategy);
    });
}
const stamp = iso => `${deDate(iso.slice(0, 10))} ${iso.slice(11, 16)}`;
async function showStrategy(newest) {
  const meta = document.getElementById('noteStrategyMeta'), text = document.getElementById('noteStrategy');
  if (!newest) { meta.textContent = "· the agent's · none yet"; text.textContent = ''; return; }
  const history = await fetch(`notes/strategy?history=1&portfolio=${encodeURIComponent(PORTFOLIO)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : []).catch(() => []);
  const pick = document.getElementById('noteVersion'), base = document.getElementById('noteVersionBase');
  const label = v => `v${v.version} · ${deDate(v.saved.slice(0, 10))} · ${v.reason}`;
  pick.replaceChildren(...history.map(v => new Option(label(v), v.version)));
  base.replaceChildren(new Option('— nothing (the text alone)', ''), ...history.map(v => new Option(label(v), v.version)));
  document.getElementById('noteStrategyPick').hidden = history.length < 2;
  const cache = new Map([[newest.version, newest]]);
  const get = async v => cache.get(v) || cache.set(v, await fetch(
    `notes/strategy?version=${v}&portfolio=${encodeURIComponent(PORTFOLIO)}`, { cache: 'no-store' }).then(r => r.json())).get(v);
  async function draw() {
    const v = await get(+pick.value || newest.version);
    meta.textContent = `· the agent's · version ${v.version} of ${history.length}, ${stamp(v.saved)} — ${v.reason}`;
    const b = base.value ? await get(+base.value) : null;
    text.replaceChildren(...(b ? lineDiff(b.text, v.text) : [document.createTextNode(v.text)]));
  }
  pick.onchange = () => {
    // by default each version is compared with the one before it
    const before = history.find(h => h.version < +pick.value);
    base.value = before ? before.version : '';
    draw();
  };
  base.onchange = draw;
  pick.value = newest.version;
  pick.onchange();
}
// Two texts line by line — the longest common run kept, what only the newer has marked added, what
// only the older had struck through. Strategies are short, so the plain quadratic table is enough.
function lineDiff(older, newer) {
  const a = older.split('\n'), b = newer.split('\n');
  const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [], line = (t, cls) => cls
    ? Object.assign(document.createElement('span'), { className: cls, textContent: t || ' ' })
    : document.createTextNode(t + '\n');
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(line(a[i])); i++; j++; }
    else if (j < b.length && (i >= a.length || L[i][j + 1] >= L[i + 1][j])) out.push(line(b[j++], 'add'));
    else out.push(line(a[i++], 'del'));
  }
  return out;
}
document.getElementById('noteBriefSave').addEventListener('click', async () => {
  const msg = document.getElementById('noteBriefMsg');
  msg.textContent = '';
  try {
    const r = await fetch(`notes/brief?portfolio=${encodeURIComponent(PORTFOLIO)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: document.getElementById('noteBrief').value }) });
    if (!r.ok) throw new Error(routeFailure(r));
    msg.textContent = 'Saved';
  } catch (err) {
    msg.textContent = `Not saved: ${err.message}`;
  }
});

// A game's trading rules in a large dialog: the text the agents read (server.py's /agents/game-rules,
// trading-rules.md in HTTP's terms), less its one line for agents, as formatted Markdown.
const rulesDialog = document.getElementById('rulesDialog');
document.getElementById('rulesClose').addEventListener('click', () => rulesDialog.close());
async function openRules() {
  const body = document.getElementById('rulesBody');
  if (!body.childElementCount) {
    try {
      const r = await fetch('agents/game-rules', { cache: 'no-store' });
      if (!r.ok) throw new Error(routeFailure(r));
      const md = (await r.text()).split('\n').filter(l => !l.includes('`POST trade`')).join('\n');
      body.replaceChildren(...renderMarkdown(md));
    } catch (err) {
      body.textContent = `The rules could not be loaded: ${err.message}`;
    }
  }
  rulesDialog.showModal();
}
// Just the Markdown the rules are written in: # headings, paragraphs, - and 1. lists (nested by
// indent), | tables |, **bold** and `code`. Text goes in as text — markup only from what is parsed.
function renderMarkdown(md) {
  const inline = text => {
    const out = [];
    for (const part of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4)
        out.push(Object.assign(document.createElement('b'), { textContent: part.slice(2, -2) }));
      else if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
        out.push(Object.assign(document.createElement('code'), { textContent: part.slice(1, -1) }));
      else if (part) out.push(document.createTextNode(part));
    }
    return out;
  };
  const el = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.append(...inline(text)); return e; };
  const blocks = [], lines = md.split('\n');
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,3})\s+(.*)/);
    if (h) { blocks.push(el(`h${h[1].length}`, h[2])); i++; continue; }
    if (line.trim().startsWith('|')) {                       // a table: header, separator, rows
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(lines[i++]);
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const table = document.createElement('table');
      rows.forEach((r, n) => {
        if (n === 1 && /^[\s|:-]+$/.test(r)) return;
        const tr = document.createElement('tr');
        cells(r).forEach(c => tr.append(el(n === 0 ? 'th' : 'td', c)));
        table.append(tr);
      });
      blocks.push(table);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s/.test(line)) {                  // a list, nested by indentation
      // the items first, each with its continuation lines — a **bold** may run across a line break
      const items = [];
      while (i < lines.length && lines[i].trim() && (/^\s*([-*]|\d+\.)\s/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        const l = lines[i++], item = l.match(/^\s*([-*]|\d+\.)\s+(.*)/);
        if (item) items.push({ indent: l.search(/\S/), ordered: /\d/.test(item[1]), text: item[2] });
        else if (items.length) items[items.length - 1].text += ' ' + l.trim();
      }
      const root = el(items[0].ordered ? 'ol' : 'ul'), stack = [{ list: root, indent: items[0].indent }];
      for (const it of items) {
        while (stack.length > 1 && it.indent < stack[stack.length - 1].indent) stack.pop();
        if (it.indent > stack[stack.length - 1].indent) {
          const sub = el(it.ordered ? 'ol' : 'ul');
          (stack[stack.length - 1].list.lastChild || stack[stack.length - 1].list).append(sub);
          stack.push({ list: sub, indent: it.indent });
        }
        stack[stack.length - 1].list.append(el('li', it.text));
      }
      blocks.push(root);
      continue;
    }
    const para = [];                                         // a paragraph: until a blank line or a block
    while (i < lines.length && lines[i].trim() && !/^(#|\s*\||\s*([-*]|\d+\.)\s)/.test(lines[i])) para.push(lines[i++].trim());
    blocks.push(el('p', para.join(' ')));
  }
  return blocks;
}

// The Config tab's "Public": every other logged-in user may view this portfolio, read only. Switched
// back if the server says no.
document.getElementById('publicFlag').addEventListener('change', async e => {
  const box = e.currentTarget, msg = document.getElementById('publicMsg');
  msg.textContent = '';
  try {
    const r = await fetch(`portfolio-public?portfolio=${encodeURIComponent(PORTFOLIO)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ public: box.checked }) });
    if (!r.ok) throw new Error(routeFailure(r));
  } catch (err) {
    box.checked = !box.checked;
    msg.textContent = `Not changed: ${err.message}`;
  }
});

// The Config tab's "Allow AI (API) access, read-only" and "…, read-write": what every API token of
// this portfolio may do, and whether an agent's trade.py session may trade it (read-write). The two
// boxes are one level — read-write ticks read-only too, and unticking read-only unticks read-write.
// Both switched back if the server says no.
async function setAiLevel(read, write) {
  const r = document.getElementById('aiRead'), w = document.getElementById('aiWrite');
  const was = [r.checked, w.checked], msg = document.getElementById('aiWriteMsg');
  [r.checked, w.checked] = [read || write, write];
  msg.textContent = '';
  try {
    const res = await fetch(`portfolio-ai?portfolio=${encodeURIComponent(PORTFOLIO)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: w.checked ? 2 : r.checked ? 1 : 0 }) });
    if (!res.ok) throw new Error(routeFailure(res));
    // the agent notes under the Transactions tab show only at read-write
    if (NOTES_ME) renderNotes({ ...NOTES_ME, ai: w.checked ? 2 : r.checked ? 1 : 0 });
  } catch (err) {
    [r.checked, w.checked] = was;
    msg.textContent = `Not changed: ${err.message}`;
  }
  showTokenRow();
}
document.getElementById('aiRead').addEventListener('change', e => setAiLevel(e.currentTarget.checked, false));
document.getElementById('aiWrite').addEventListener('change', e => setAiLevel(true, e.currentTarget.checked));

// The Config tab's API tokens, for a script or an AI to call this server as the user
// (Authorization: Bearer …) — each bound to this portfolio, and shown only while it allows AI access,
// since that is when one is any use. Each is kept, so its Copy token hands it to an agent at any
// time — what it may do is the portfolio's AI access, read-only or read-write; the list says what
// each is for and when it was last used, with a Revoke. A token made before tokens were bound (no
// portfolio) is listed too, to be revoked: it no longer works.
let TOKENS_LOADED = false, BRIEF_LOADED = false;
// both rows under the AI checkbox show while it is ticked: the tokens, and — for a game, whose agent
// they are for — the special instructions
const showTokenRow = () => {
  const ai = document.getElementById('aiRead').checked;
  document.getElementById('tokenRow').hidden = !(TOKENS_LOADED && ai);
  document.getElementById('briefRow').hidden = !(BRIEF_LOADED && ai && PORTFOLIO_TYPE === 'game');
};
// the Clipboard API wants a secure page (https, or localhost); served over plain http to another
// machine, the old way still works
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not allowed here */ }
  const area = Object.assign(document.createElement('textarea'), { value: text });
  area.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* nothing more to try */ }
  area.remove();
  return ok;
}
function renderTokens() {
  fetch(`tokens?portfolio=${encodeURIComponent(PORTFOLIO)}`, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
    .then(list => {
      TOKENS_LOADED = true;
      showTokenRow();
      // none yet: say what the boxes alone do not give an agent
      if (!list.length) {
        document.getElementById('tokenList').replaceChildren(Object.assign(document.createElement('div'),
          { className: 'muted', textContent: 'For write access, you must create a token and give it to the agent' }));
        return;
      }
      document.getElementById('tokenList').replaceChildren(...list.map(t => {
        const row = document.createElement('div');
        const what = Object.assign(document.createElement('span'), { textContent: `Token: '${t.label}'` });
        const when = Object.assign(document.createElement('span'), { className: 'muted',
          textContent: `made ${deDate(t.created.slice(0, 10))} · ` +
                       (t.last_used ? `last used ${deDate(t.last_used.slice(0, 10))}` : 'never used') });
        const copy = Object.assign(document.createElement('button'), { type: 'button', className: 'dt-addsel',
                                                                       textContent: 'Copy token' });
        if (!t.token || !t.portfolio) {
          copy.disabled = true;
          when.textContent += ' · no longer works — revoke it and create a new one';
        }
        copy.addEventListener('click', async () => {
          copy.textContent = await copyText(t.token) ? 'Copied' : 'Copy failed';
          setTimeout(() => { copy.textContent = 'Copy token'; }, 1500);
        });
        // everything an agent elsewhere needs to start: where, which portfolio, the token, and to read
        // the instructions first (server.py's /agents.md)
        const prompt = Object.assign(document.createElement('button'), { type: 'button', className: 'dt-addsel',
          textContent: 'Copy agent prompt', title: 'Copy a short instruction for an AI agent, the token included' });
        prompt.disabled = copy.disabled;
        prompt.addEventListener('click', async () => {
          const base = PUBLIC_URL || location.href.replace(/[^/]*([?#].*)?$/, '');
          const label = document.getElementById('portfolioLabel').value || PORTFOLIO;
          const text = `You have access to my Portfolioviz portfolio "${label}" (a ${PORTFOLIO_TYPE} portfolio) ` +
            `at ${base} with the API token ${t.token}` +
            (document.getElementById('aiWrite').checked ? '' : ' (read only)') +
            `. Before anything else, read ${base}agents.md and follow it.` +
            (PORTFOLIO_TYPE === 'game' ? ` You are the agent trading it: then read ${base}agents/game-agent and work by it.` : '');
          prompt.textContent = await copyText(text) ? 'Copied' : 'Copy failed';
          setTimeout(() => { prompt.textContent = 'Copy agent prompt'; }, 1500);
        });
        const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'dt-addsel txdanger',
                                                                      textContent: 'Revoke' });
        btn.addEventListener('click', async () => {
          if (!confirm(`Revoke the token "${t.label}"? Whatever uses it can no longer get in.`)) return;
          const r = await fetch('token-revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                  body: JSON.stringify({ id: t.id }) }).catch(() => null);
          if (r && r.ok) renderTokens();
          else document.getElementById('tokenMsg').textContent = r ? routeFailure(r) : 'Revoke failed';
        });
        row.append(what, copy, prompt, btn, when);
        return row;
      }));
    })
    .catch(() => { /* served without logins, or by an older server.py */ });
}
document.getElementById('tokenForm').addEventListener('submit', async e => {
  e.preventDefault();
  const label = document.getElementById('tokenLabel').value.trim(), msg = document.getElementById('tokenMsg');
  msg.textContent = '';
  try {
    const r = await fetch('tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ label, portfolio: PORTFOLIO }) });
    if (!r.ok) throw new Error(routeFailure(r));
    document.getElementById('tokenLabel').value = '';
    renderTokens();
  } catch (err) {
    msg.textContent = `Not created: ${err.message}`;
  }
});

// The Config tab's "Create new portfolio": what the type picked means, beside it.
const newType = document.getElementById('newPortfolioType');
const showNewType = () => {
  document.getElementById('newPortfolioTypeText').textContent = (TYPE_TEXT[newType.value] || {}).create || '';
};
newType.addEventListener('change', showNewType);
showNewType();

// The Config tab's "Other portfolios": every portfolio the user may open but this one, each a link to
// it and — where they may change it — a Delete. That purges it on the server (all its data, for
// good), so it asks first; the current portfolio is not offered, so the page never
// deletes what it is showing.
function renderOtherPortfolios(list) {
  const others = list.filter(p => p.id !== PORTFOLIO);
  document.getElementById('otherPortfolios').hidden = !others.length;
  document.getElementById('otherPortfolioList').replaceChildren(...others.map(p => {
    const row = document.createElement('div');
    const link = Object.assign(document.createElement('a'), { href: '#', textContent: p.label || p.id });
    // from the Config tab, to the same tab of the other portfolio
    link.addEventListener('click', e => { e.preventDefault(); gotoPortfolio(p.id, 'config'); });
    const what = Object.assign(document.createElement('span'), { className: 'muted',
      textContent: `${p.id} · ${p.type}${p.write === false ? ' · read only' : ''}` });
    row.append(link, what);
    if (p.write === false) return row;
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'dt-addsel', textContent: 'Delete' });
    const msg = Object.assign(document.createElement('span'), { className: 'err' });
    btn.addEventListener('click', async () => {
      if (!confirm(`Delete portfolio "${p.label || p.id}" (${p.id}) and all its data — positions, ` +
                   'transactions, settings? This cannot be undone.')) return;
      btn.disabled = true;
      msg.textContent = '';
      try {
        const r = await fetch(`portfolio-delete?portfolio=${encodeURIComponent(p.id)}`, { method: 'POST' });
        if (!r.ok) throw new Error(r.status === 404 ? STALE_MSG : (await r.text()).trim() || routeFailure(r));
        row.remove();
        [...document.getElementById('portfolioSel').options].find(o => o.value === p.id)?.remove();
        if (!document.getElementById('otherPortfolioList').children.length)
          document.getElementById('otherPortfolios').hidden = true;
      } catch (err) {
        msg.textContent = `Could not delete: ${err.message}`;
        btn.disabled = false;
      }
    });
    row.append(btn, msg);
    return row;
  }));
}

// server.py is a long-running process, so it can be older than the page it serves — and then
// lacks routes this page relies on. Two ways that shows: /portfolios lacks a field every current
// server sends; or a route answers 404, which from server.py means "no such route" — routeFailure
// turns that into the same advice instead of a bare "File not found".
const STALE_MSG = 'The server is older than this page — restart it (Ctrl-C, ./start.sh) and reload.';
function staleServer() {
  document.getElementById('portfolioType').textContent = '· ' + STALE_MSG;
  document.getElementById('emptyPortfolioHow').textContent = STALE_MSG;
  reportError('server', STALE_MSG);
}
const routeFailure = r => r.status === 404 ? STALE_MSG : r.status === 401 ? 'Logged out — reload to log in again.'
  : `${r.status} ${r.statusText}`;

// where agents elsewhere reach this server (server.py's public_url) — /me says; until then, here
let PUBLIC_URL = '';
let DEFAULT_PORTFOLIO = '', MY_PORTFOLIOS = null;
// shown for one of the user's own portfolios that is not their default yet — once both /me (the
// default) and /portfolios (theirs) are in, whichever lands last
function showMakeDefault() {
  document.getElementById('makeDefault').hidden = !MY_PORTFOLIOS || !DEFAULT_PORTFOLIO ||
    !MY_PORTFOLIOS.some(p => p.id === PORTFOLIO) || PORTFOLIO === DEFAULT_PORTFOLIO;
}
// The Config tab's "Make default": the portfolio this user's page opens with when the address names
// none — their own, not everyone's (server.py's /default-portfolio).
document.getElementById('makeDefault').addEventListener('click', async e => {
  const btn = e.currentTarget, msg = document.getElementById('portfolioLabelMsg');
  try {
    const r = await fetch('default-portfolio', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                 body: JSON.stringify({ portfolio: PORTFOLIO }) });
    if (!r.ok) throw new Error(routeFailure(r));
    DEFAULT_PORTFOLIO = PORTFOLIO;
    btn.hidden = true;
    msg.textContent = 'Now your default';
  } catch (err) {
    msg.textContent = `Not changed: ${err.message}`;
  }
});
// The Config tab's first row: who is logged in (server.py's /me), and the way out. Served without
// logins (the regression check) there is nobody, and the row stays hidden.
fetch('me', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
  .then(({ user, restart, publicUrl, default: home }) => {
    // "Make default", unless this portfolio is the user's default already (or not one of theirs)
    DEFAULT_PORTFOLIO = home || '';
    showMakeDefault();
    PUBLIC_URL = publicUrl ? publicUrl.replace(/\/?$/, '/') : '';
    // an agent elsewhere cannot reach "localhost": say so where tokens are handed out
    const note = document.getElementById('tokenUrlNote');
    note.hidden = !/^https?:\/\/(localhost|127\.|\[::1\])/.test(PUBLIC_URL);
    note.textContent = `This server knows itself only as ${PUBLIC_URL} — an agent on another machine cannot ` +
      'reach that. An admin sets where others reach it: scripts/db.py config set publicUrl \'"https://…"\'';
    document.getElementById('userName').textContent = user;
    document.getElementById('logoutForm').hidden = false;
    document.getElementById('logoutSep').hidden = false;
    document.getElementById('btnRestart').hidden = !restart;
  })
  .catch(() => { /* not logged in, or not server.py */ });

// "Restart Server": shown to an admin while the server runs older code than is on disk (/me's
// restart). The server answers, then replaces itself; the page waits until it answers again —
// with its new code, so restart is false — and reloads.
document.getElementById('btnRestart').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Restarting…';
  try {
    const r = await fetch('restart', { method: 'POST' });
    const text = (await r.text()).trim();
    if (!r.ok) throw new Error(text && !text.startsWith('<') ? text : routeFailure(r));
    for (let i = 0; i < 40; i++) {
      await new Promise(done => setTimeout(done, 500));
      const me = await fetch('me', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
      if (me && !me.restart) { location.reload(); return; }
    }
    throw new Error('the server did not come back within 20 s — see its terminal');
  } catch (err) {
    reportError('restart server', err);
    btn.disabled = false;
    btn.textContent = 'Restart Server';
  }
});
document.getElementById('logoutForm').addEventListener('submit', async e => {
  e.preventDefault();
  await fetch('logout', { method: 'POST' }).catch(() => {});
  location.href = 'login.html';
});

// The Config tab's first row: renames the current portfolio's label — its name,
// and so the ?portfolio= in every URL, stays as it is. The picker's own entry follows without a
// reload; nothing else on the page shows the label.
document.getElementById('portfolioLabelForm').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = document.getElementById('portfolioLabelMsg');
  const label = document.getElementById('portfolioLabel').value.trim();
  if (!label) return;
  msg.className = '';
  msg.textContent = '';
  try {
    const r = await fetch(`portfolio-label?portfolio=${encodeURIComponent(PORTFOLIO)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
    if (!r.ok) throw new Error(r.status === 404 ? STALE_MSG : r.statusText || `HTTP ${r.status}`);
    const opt = [...document.getElementById('portfolioSel').options].find(o => o.value === PORTFOLIO);
    if (opt) opt.textContent = label;
    msg.className = 'muted';
    msg.textContent = 'Saved';
  } catch (err) {
    msg.className = 'err';
    msg.textContent = `Could not rename: ${err.message}`;
  }
});

// The Config tab's "Create new portfolio": has server.py create it under the next id (pid17), the
// label typed being what the page shows, and switches to it — empty, so showEmptyPortfolio's note
// stands in for the charts until its first transaction.
async function createPortfolio(label) {
  const err = document.getElementById('newPortfolioErr');
  err.textContent = '';
  try {
    const type = document.getElementById('newPortfolioType').value;
    const r = await fetch('portfolios', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ label, type }) });
    if (!r.ok) {
      const text = (await r.text()).trim();
      throw new Error(r.status === 404 ? STALE_MSG : text && !text.startsWith('<') ? text : r.statusText || `HTTP ${r.status}`);
    }
    gotoPortfolio((await r.json()).id);
  } catch (e) {
    err.textContent = `Could not create portfolio "${label}": ${e.message}`;
  }
}
document.getElementById('newPortfolioForm').addEventListener('submit', e => {
  e.preventDefault();
  const label = document.getElementById('newPortfolioLabel').value.trim();
  if (label) createPortfolio(label);
});

// The step before showEmptyPortfolio, in the same panel: the portfolio asked for does not exist —
// none does yet, on a new database, or just not this name. The picker (when there is anything to
// pick) and the Config tab's "Create new portfolio" form move in; creating one switches to it, and
// being new it is empty, so showEmptyPortfolio takes over from there.
function showNoPortfolio(list) {
  document.getElementById('emptyPortfolioMsg').hidden = true;
  const msg = document.getElementById('noPortfolioMsg');
  msg.textContent = list.length ? `There is no portfolio "${PORTFOLIO}". Pick one, or create a new one.`
                                : 'There are no portfolios yet. Create the first one:';
  msg.hidden = false;
  const slot = document.getElementById('emptyPortfolioSlot');
  if (list.length) slot.appendChild(document.getElementById('portfolioSel'));
  slot.appendChild(document.getElementById('newPortfolioForm'));
  document.getElementById('emptyPortfolio').hidden = false;
}

// A portfolio with no open position — new, not yet refreshed — has nothing for #app to draw, so it
// stays hidden and this note stands in for it. The picker moves in with it, or there would be no
// way out short of editing the URL.
function showEmptyPortfolio() {
  document.getElementById('emptyPortfolioName').textContent = PORTFOLIO;
  if (!PORTFOLIO_TYPE) document.getElementById('emptyPortfolioHow').textContent = 'Fill it, then reload.';
  const slot = document.getElementById('emptyPortfolioSlot');
  slot.appendChild(document.getElementById('portfolioSel'));
  // the list itself, empty: its header and add row are how the first transaction gets in
  slot.appendChild(document.getElementById('tblTrades'));
  slot.appendChild(document.getElementById('txAdd'));
  slot.appendChild(document.getElementById('txImport'));
  refreshManualTools();
  document.getElementById('emptyPortfolio').hidden = false;
}

// The Transactions tab's "Import Trade Republic file": the export goes to server.py's /import-tr route,
// which runs import_tr.py on it and keeps no copy. That script's own
// report — how many rows were new, how many already imported, anything it could not place — is
// shown as-is, and kept across the reload that then picks up the rebuilt portfolio.
document.getElementById('trImportForm').addEventListener('submit', async e => {
  e.preventDefault();
  const file = document.getElementById('trImportFile').files[0];
  if (!file) return;
  const btn = e.submitter || e.target.querySelector('button[type="submit"]');
  const log = document.getElementById('trImportLog');
  btn.disabled = true;
  log.hidden = false;
  log.textContent = `Importing ${file.name}…`;
  try {
    const r = await fetch(`import-tr?portfolio=${encodeURIComponent(PORTFOLIO)}&name=${encodeURIComponent(file.name)}`,
                          { method: 'POST', body: file });
    const text = (await r.text()).trim();
    // a route-level refusal (send_error) comes back as an HTML page — its status line says it
    log.textContent = r.ok || !text.startsWith('<') ? text : routeFailure(r);
    if (r.ok) reloadKeepingLog(log);
  } catch (err) {
    log.textContent = `Import failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

// The Transactions tab's "Import PViz CSV": the pasted lines go to server.py's
// /import-csv route, which runs import_csv.py on them — all checked first, nothing imported on any
// problem, duplicates skipped. Its report is shown as-is; whatever it imported is new (unverified)
// until #csvPending accepts it or deletes it again. The textarea grows with what is pasted.
const csvText = document.getElementById('csvImportText');
function csvGrow() {
  csvText.style.height = 'auto';
  csvText.style.height = `${csvText.scrollHeight + 2}px`;
}
csvText.addEventListener('input', csvGrow);
async function postImportCsv(query, body, log, btn) {
  btn.disabled = true;
  log.hidden = false;
  log.textContent = 'Working…';
  try {
    const r = await fetch(`import-csv?portfolio=${encodeURIComponent(PORTFOLIO)}${query}`,
                          { method: 'POST', headers: { 'Content-Type': 'text/csv; charset=utf-8' }, body });
    const text = (await r.text()).trim();
    log.textContent = r.ok || !text.startsWith('<') ? text : routeFailure(r);
    return r.ok;
  } catch (err) {
    log.textContent = `Import failed: ${err.message}`;
    return false;
  } finally {
    btn.disabled = false;
  }
}
document.getElementById('csvImportForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = e.submitter || e.target.querySelector('button[type="submit"]');
  const log = document.getElementById('csvImportLog');
  // nothing new (all duplicates) changed nothing: no reload, and the paste stays to be looked at
  if (await postImportCsv('', csvText.value, log, btn) && !/\b0 new\b/.test(log.textContent)) reloadKeepingLog(log);
});
// "Export PViz CSV": every transaction of this portfolio in the same format (server.py's
// /export-csv), onto the clipboard — pasted into another portfolio's import, it replicates this one.
document.getElementById('csvExport').addEventListener('click', async e => {
  const btn = e.currentTarget, msg = document.getElementById('csvExportMsg');
  btn.disabled = true;
  msg.textContent = '';
  try {
    const r = await fetch(`export-csv?portfolio=${encodeURIComponent(PORTFOLIO)}`, { cache: 'no-store' });
    const text = await r.text();
    if (!r.ok) throw new Error(text.trim() && !text.startsWith('<') ? text.trim() : routeFailure(r));
    const lines = text.split('\n').filter(l => l && !l.startsWith('#')).length - 1;
    const left = text.split('\n').filter(l => l.startsWith('#')).length;
    msg.textContent = await copyText(text)
      ? `${lines} transactions copied` + (left ? ` (${left} left out — see the # lines)` : '')
      : 'Copy failed';
  } catch (err) {
    msg.textContent = `Export failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

// accept: the new rows become ordinary transactions; delete: every row not yet accepted is gone —
// the rollback of a bad paste, so it asks first. Either reloads, so the list shows it.
async function settleCsv(action, btn) {
  const log = document.getElementById('csvImportLog');
  if (await postImportCsv(`&action=${action}`, '', log, btn)) reloadKeepingLog(log);
}
document.getElementById('csvAccept').addEventListener('click', e => settleCsv('accept', e.currentTarget));
document.getElementById('csvDiscard').addEventListener('click', e => {
  if (confirm(`${document.getElementById('csvPendingText').textContent}: delete them all? ` +
              'Accepted transactions are not touched.')) settleCsv('discard', e.currentTarget);
});

// Every change to a manual portfolio rebuilds its CSVs on the server, and a reload is what brings
// them in (the same as after Update) — back onto this tab, so the list shows the change at once.
function reloadOnTransactions(view = 'trades') {
  const q = new URLSearchParams(location.search);
  q.set('view', view);
  if ('?' + q.toString() === location.search) location.reload();
  else location.search = q.toString();
}
// An import's report, carried across that reload: put back into the same log box, once.
const IMPORT_LOG_KEY = 'portfolioviz.importLog';
function reloadKeepingLog(log) {
  try {
    sessionStorage.setItem(IMPORT_LOG_KEY, JSON.stringify({ id: log.id, text: log.textContent }));
  } catch { /* the report is just not shown again */ }
  reloadOnTransactions();
}
try {
  const kept = JSON.parse(sessionStorage.getItem(IMPORT_LOG_KEY) || 'null');
  sessionStorage.removeItem(IMPORT_LOG_KEY);
  const log = kept && document.getElementById(kept.id);
  if (log) Object.assign(log, { textContent: kept.text, hidden: false });
} catch { /* nothing kept */ }

// "Add transaction": buys and sells entered by hand, for a virtual demo portfolio. server.py's
// /manual-tx route runs manual_tx.py, which validates (instrument in the registry, no sale beyond
// what is held, no future date), writes the portfolio's manual_ledger.csv and rebuilds its CSVs.
// The instruments offered are the registry's priced ones — a virtual position is tracked by its
// price series — plus "+ New instrument…", which registers one first (see the dialog below). The
// price is prefilled with that series' close on the date picked, editable after.
//
// Two things must be in hand before this can draw: the portfolio's kind (from /portfolios, see
// applyPortfolioType) and the registry (from ingest). Either can land first, so both call this and
// it simply waits for the other.
const NEW_INSTRUMENT = '+new';            // not an ISIN, so never confused with one
const TX_FORM_KEY = 'portfolioviz.txForm';   // date, type and depot, kept across the reload an add causes
let TX_ISIN_PREV = '';
function txOption(inst) {
  const o = document.createElement('option');
  o.value = inst.id;
  o.textContent = inst.display || inst.name;
  return o;
}
function refreshManualTools() {
  refreshGameTools();
  // nothing to export from a portfolio with no transactions yet
  document.getElementById('csvExportRow').hidden = !(TRADES.length || CASH.length);
  if (PORTFOLIO_TYPE !== 'normal' || !INSTRUMENTS.size) return;
  const sel = document.getElementById('txIsin');
  if (sel.options.length) return;
  const priced = [...new Set(INSTRUMENTS.values())]
    .filter(inst => (SOURCES.get(inst.id) || {}).symbol)
    .sort((a, b) => (a.display || a.name).localeCompare(b.display || b.name));
  // nothing picked to start with — the select is required, so an instrument has to be chosen
  // rather than whatever happened to sort first; "+ New instrument…" heads the list
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'Choose instrument…';
  none.disabled = none.selected = true;
  const add = document.createElement('option');
  add.value = NEW_INSTRUMENT;
  add.textContent = '+ New instrument…';
  sel.replaceChildren(none, add, ...priced.map(txOption));
  // money is entered in the portfolio currency — the fields say which (see also the price hint)
  document.getElementById('txPrice').placeholder = `Price (${CCY})`;
  document.getElementById('txPrice').title = `Price per share in ${CCY}`;
  document.getElementById('txFee').placeholder = `Fee (${CCY})`;
  document.getElementById('txCashAmount').placeholder = `Amount (${CCY})`;
  // the depots offered: every one the portfolio's transactions and cash name, and "Manual" — the
  // field takes any other name too, for a depot with nothing in it yet
  const depots = new Set(['Manual', ...TRADES.map(t => t.depot), ...CASH.map(c => c.depot)].filter(Boolean));
  document.getElementById('txDepots').replaceChildren(...[...depots].sort().map(name =>
    Object.assign(document.createElement('option'), { value: name })));
  const day = document.getElementById('txDate');
  day.max = TODAY;
  let kept = {};
  try { kept = JSON.parse(sessionStorage.getItem(TX_FORM_KEY) || '{}'); } catch { /* none */ }
  day.value = kept.date || TODAY;
  if (kept.type) document.getElementById('txType').value = kept.type;
  if (kept.depot) document.getElementById('txDepot').value = kept.depot;
  TX_ISIN_PREV = '';
  txCashMode();
}

let PREFILL_TOKEN = 0;
async function prefillTxPrice() {
  const isin = document.getElementById('txIsin').value, day = document.getElementById('txDate').value;
  const hint = document.getElementById('txHint');
  if (!isin || isin === NEW_INSTRUMENT || !day) { hint.textContent = ''; return; }
  const token = ++PREFILL_TOKEN;
  const series = await loadSeries(seriesKey({ identifier: isin }));
  if (token !== PREFILL_TOKEN) return;                 // a newer pick is on its way
  const i = series ? lastIndexAtOrBefore(series.rows, day) : -1;
  if (i < 0) { hint.textContent = 'no price on file for that date'; return; }
  const row = series.rows[i];
  document.getElementById('txPrice').value = deNum(+row.close.toFixed(4));
  // every stored close is already in the portfolio currency (update_prices.py converts on write);
  // when the listing quotes in another, say so and show the quote it came from, so nobody types a
  // dollar price into a euro field
  const foreign = row.raw > 0 && row.ccy && row.ccy !== CCY;
  hint.textContent = `close on ${deDate(row.date)}` +
    (foreign ? `: ${+row.raw.toFixed(4)} ${row.ccy} = ${fmtMoney2(row.close)}` : '');
  txFigures();
}

// A number as typed — or pasted — into a transaction field, as the server reads it. Both German
// and English grouping go: with both separators the last one is the decimal point ("1.234,56",
// "1,234.56"); a separator repeated ("1.234.567"), or a single one with exactly three digits after
// it and a group of 1–3 before ("1.234", "1,234"), groups thousands; any other single one is the
// decimal point ("12,5", "12.5", "0,125"). deNum is the way back, for a field filled in from a
// stored figure: a comma, and never exactly three decimals, which would read back as thousands.
function decimal(s) {
  s = String(s).trim();
  const sign = s.startsWith('-') ? '-' : '';
  s = s.slice(sign.length);
  const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  if (last < 0) return sign + s;
  const parts = s.split(s[last]);
  const grouped = !(s.includes('.') && s.includes(',')) &&
    (parts.length > 2 || (parts[1].length === 3 && /^[1-9][0-9]{0,2}$/.test(parts[0])));
  if (grouped) return sign + s.replace(/[.,]/g, '');
  return sign + s.slice(0, last).replace(/[.,]/g, '') + '.' + s.slice(last + 1);
}
const deNum = x => String(x).replace(/\.([0-9]{3})$/, '.$10').replace('.', ',');
const DEC_PATTERN = '[0-9]{1,3}(\\.[0-9]{3})+(,[0-9]+)?|[0-9]{1,3}(,[0-9]{3})+(\\.[0-9]+)?|[0-9]+([.,][0-9]+)?';
const DEC_INPUT = `type="text" inputmode="decimal" class="dec" pattern="${DEC_PATTERN}"`;

// Amount and Net in the add row, as the list would show them once added: gross, then with the
// fee on top of a buy or off a sale
function txFigures() {
  const v = id => num(decimal(document.getElementById(id).value));
  const gross = v('txShares') * v('txPrice');
  const net = document.getElementById('txType').value === 'sell' ? gross - v('txFee') : gross + v('txFee');
  document.getElementById('txAmount').textContent = gross ? fmtMoney2(gross) : '';
  document.getElementById('txNet').textContent = gross ? fmtMoney2(net) : '';
}
['txShares', 'txPrice', 'txFee', 'txType'].forEach(id =>
  document.getElementById(id).addEventListener('input', txFigures));

// Deposit / Withdrawal in the add row: no instrument, shares, price or fee — just an amount, typed
// into the Amount column. The other fields are disabled (and so neither required nor submitted).
const isCashType = () => ['deposit', 'withdrawal'].includes(document.getElementById('txType').value);
function txCashMode() {
  const cash = isCashType();
  ['txIsin', 'txShares', 'txPrice', 'txFee'].forEach(id => { document.getElementById(id).disabled = cash; });
  document.getElementById('txCashAmount').hidden = !cash;
  document.getElementById('txCashAmount').required = cash;
  document.getElementById('txAmount').hidden = cash;
  document.getElementById('txNet').textContent = '';
  document.getElementById('txHint').textContent = '';
  if (!cash) { txFigures(); prefillTxPrice(); }
}
document.getElementById('txType').addEventListener('change', txCashMode);
document.getElementById('txDate').addEventListener('change', prefillTxPrice);
document.getElementById('txIsin').addEventListener('change', e => {
  if (e.target.value === NEW_INSTRUMENT) { INST_FOR = 'tx'; openInstrumentDialog(); return; }
  TX_ISIN_PREV = e.target.value;
  prefillTxPrice();
});

// The add, a row's edit and its delete. manual_tx.py's refusal ("that would sell more than is
// held …") is shown by the form it came from; a success reloads onto this tab, where the list
// already shows it.
async function postManualTx(query, tx, msg = document.getElementById('txMsg')) {
  msg.textContent = '';
  try {
    const r = await fetch(`manual-tx?portfolio=${encodeURIComponent(PORTFOLIO)}${query}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tx || {}) });
    const text = (await r.text()).trim();
    if (!r.ok) throw new Error(text && !text.startsWith('<') ? text.split('\n').pop() : routeFailure(r));
    reloadOnTransactions();
  } catch (err) {
    msg.textContent = err.message;
  }
}
document.getElementById('txForm').addEventListener('submit', e => {
  e.preventDefault();
  const val = id => document.getElementById(id).value;
  if (!isCashType() && val('txIsin') === NEW_INSTRUMENT) return;
  try {
    sessionStorage.setItem(TX_FORM_KEY, JSON.stringify({ date: val('txDate'), type: val('txType'),
                                                         depot: val('txDepot') }));
  } catch { /* the form just starts fresh after the reload */ }
  postManualTx('', isCashType()
    ? { date: val('txDate'), depot: val('txDepot'), type: val('txType'), amount: decimal(val('txCashAmount')) }
    : { date: val('txDate'), depot: val('txDepot'), isin: val('txIsin'), type: val('txType'),
        shares: decimal(val('txShares')), price: decimal(val('txPrice')), fee: decimal(val('txFee')) || 0 });
});

// A row's Edit, in a manual portfolio's list (see renderTrades): an editor row opens under it, one
// at a time. Any buy, sale or dividend — hand-entered or imported, from Trade Republic or a CSV
// paste — can be changed: date, depot, shares, price, fee and tax (a buy or sale may also become the
// other); any deposit, withdrawal or interest: date, depot and amount. Its instrument stays (delete
// and add again for another). Correcting what the broker booked is the user's call; manual_tx.py
// keeps an imported row's id, so a re-import does not undo it. Anything else (a tax refund, a
// warrant's exercise) can only be deleted.
function openTxEditor(tr, t) {
  document.querySelectorAll('#tblTrades tr.txedit').forEach(r => r.remove());
  const what = `${t.datetime.slice(0, 10)} ${TYPE_LABEL[t.type] || t.type}` +
    (t.cash ? ` of ${fmtMoney2(Math.abs(num(t.amount)))}` : ` of ${displayName(t)}`);
  const trade = !t.cash && (t.type === 'buy' || t.type === 'sell');
  const dividend = !t.cash && t.type === 'dividend';
  const cash = t.cash && ['deposit', 'withdrawal', 'interest'].includes(t.type);
  const row = document.createElement('tr');
  row.className = 'txedit';
  const td = document.createElement('td');
  td.colSpan = tr.children.length;
  const form = document.createElement('form');
  form.className = 'configrow';
  // a sale's tax may be negative: a refund
  const dec = (name, placeholder, value, required = true) =>
    `<input ${name === 'tax' ? DEC_INPUT.replace(DEC_PATTERN, `-?(${DEC_PATTERN})`) : DEC_INPUT} name="${name}" ` +
    `${required ? 'required ' : ''}placeholder="${placeholder}" ` +
    `aria-label="${placeholder}" value="${value ? deNum(value) : ''}">`;
  const head = `<input type="date" name="date" required max="${TODAY}" value="${t.datetime.slice(0, 10)}">` +
    `<input type="text" name="depot" list="txDepots" required maxlength="40" aria-label="Depot" autocomplete="off">`;
  const typeSel = options =>
    `<select name="type" class="pick" aria-label="Type">${options.map(o =>
      `<option value="${o}">${TYPE_LABEL[o]}</option>`).join('')}</select>`;
  const save = `<button type="submit" class="dt-addsel">Save</button>`;
  form.innerHTML = cash
    ? head + typeSel(t.type === 'interest' ? ['interest'] : ['deposit', 'withdrawal']) +
      dec('amount', `Amount (${CCY})`, Math.abs(num(t.amount))) + save
    : trade || dividend
    ? head + typeSel(dividend ? ['dividend'] : ['buy', 'sell']) +
      dec('shares', 'Shares', num(t.shares)) +
      dec('price', dividend ? `Gross per share (${CCY})` : `Price (${CCY})`, num(t.price)) +
      (dividend ? '' : dec('fee', `Fee (${CCY})`, num(t.fee), false)) +
      dec('tax', `Tax (${CCY})`, num(t.tax), false) + save
    : `<span class="muted">This kind of transaction can be deleted, not edited.</span>`;
  form.insertAdjacentHTML('beforeend',
    `<button type="button" class="dt-addsel txdanger" data-act="delete">Delete</button>` +
    `<button type="button" class="dt-addsel" data-act="cancel">Cancel</button><span class="err"></span>`);
  const f = form.elements;
  if (f.type) f.type.value = t.type;
  if (f.depot) f.depot.value = t.depot;
  const msg = form.querySelector('.err');
  const id = encodeURIComponent(t.transactionId);
  form.addEventListener('submit', e => {
    e.preventDefault();
    postManualTx(`&edit=${id}`, cash
      ? { date: f.date.value, depot: f.depot.value, type: f.type.value, amount: decimal(f.amount.value) }
      : { date: f.date.value, depot: f.depot.value, type: f.type.value, shares: decimal(f.shares.value),
          price: decimal(f.price.value), fee: f.fee ? decimal(f.fee.value) || 0 : 0,
          tax: decimal(f.tax.value) || 0 }, msg);
  });
  form.querySelector('[data-act="delete"]').addEventListener('click', () => {
    if (confirm(`Delete ${what}?`)) postManualTx(`&delete=${id}`, null, msg);
  });
  form.querySelector('[data-act="cancel"]').addEventListener('click', () => row.remove());
  td.appendChild(form);
  row.appendChild(td);
  tr.after(row);
}

// whether this portfolio gets the "Trade now" frame — a game its user may trade (applyPortfolioType)
let GAME_TRADE = false;
// A game's "Trade now" (see #gameTrade): no date, no price to type — trade.py's own quote and its
// buy or sell, at a live price under trading-rules.md, through server.py's /quote and /trade. Its
// refusals (market closed, not enough cash, more than is held) are shown as they come; a trade done
// reloads onto this tab, its report kept. Instruments: what the game holds first, then every priced
// one in the registry.
function refreshGameTools() {
  if (PORTFOLIO_TYPE !== 'game' || !INSTRUMENTS.size) return;
  const sel = document.getElementById('gtIsin');
  if (sel.options.length) return;
  const held = new Set(ITEMS.map(d => d.identifier));
  const priced = [...new Set(INSTRUMENTS.values())].filter(inst => (SOURCES.get(inst.id) || {}).symbol)
    .sort((a, b) => (a.display || a.name).localeCompare(b.display || b.name));
  const group = (label, list) => {
    const g = Object.assign(document.createElement('optgroup'), { label });
    g.append(...list.map(txOption));
    return g;
  };
  const none = Object.assign(document.createElement('option'), { value: '', textContent: 'Choose instrument…' });
  none.disabled = none.selected = true;
  // one the registry does not have yet: the same dialog as the Transactions tab's registers it
  const add = Object.assign(document.createElement('option'), { value: NEW_INSTRUMENT, textContent: '+ New instrument…' });
  const mine = priced.filter(inst => held.has(inst.id));
  sel.replaceChildren(none, add, ...(mine.length ? [group('Held', mine)] : []),
                      group('All', priced.filter(inst => !held.has(inst.id))));
  gtModes();
}
// a buy is for an amount of euros (fee included) or of shares; a sale for shares or all of them
function gtModes() {
  const sell = document.getElementById('gtSide').value === 'sell';
  const unit = document.getElementById('gtUnit'), amount = document.getElementById('gtAmount');
  unit.querySelector('[value="eur"]').disabled = sell;
  unit.querySelector('[value="all"]').disabled = !sell;
  if (unit.selectedOptions[0].disabled) unit.value = sell ? 'shares' : 'eur';
  amount.disabled = unit.value === 'all';
  amount.required = !amount.disabled;
  amount.placeholder = unit.value === 'eur' ? `Amount (${CCY})` : 'Shares';
  document.getElementById('gtGo').textContent = sell ? 'Sell now' : 'Buy now';
}
['gtSide', 'gtUnit'].forEach(id => document.getElementById(id).addEventListener('change', gtModes));
let GT_PREV = '';                      // the pick before "+ New instrument…", to go back to on cancel
// the ISIN of what is picked, beside the picker — the names alone can be alike
const gtShowIsin = () => {
  const v = document.getElementById('gtIsin').value;
  document.getElementById('gtIsinText').textContent = v && v !== NEW_INSTRUMENT ? `ISIN: ${v}` : '';
};
document.getElementById('gtIsin').addEventListener('change', e => {
  gtShowIsin();
  if (e.target.value !== NEW_INSTRUMENT) { GT_PREV = e.target.value; return; }
  INST_FOR = 'game';
  openInstrumentDialog();
});
const gtLog = document.getElementById('gameTradeLog');
const gtName = () => document.getElementById('gtIsin').selectedOptions[0]?.textContent || '';
async function gtCall(url, init) {
  const r = await fetch(url, init);
  const text = (await r.text()).trim();
  try { return JSON.parse(text); }
  catch { return { ok: false, error: text && !text.startsWith('<') ? text : routeFailure(r) }; }
}
const gtRefusal = q => `${q.error}${q.hint ? ` — ${q.hint}` : ''}`;
document.getElementById('gtQuote').addEventListener('click', async e => {
  const isin = document.getElementById('gtIsin').value;
  if (!isin) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  gtLog.hidden = false;
  gtLog.textContent = `Quoting ${gtName()}…`;
  try {
    const q = await gtCall(`quote?instrument=${encodeURIComponent(isin)}`, { cache: 'no-store' });
    gtLog.textContent = !q.ok ? gtRefusal(q)
      : !q.tradable_now ? `${gtName()}: no trade possible now — ${q.why}` +
                          (q.last_close ? `. Last close ${fmtMoney2(q.last_close)} on ${deDate(q.last_close_date)}.` : '')
      : `${gtName()}: a buy pays ${fmtMoney2(q.buy_price)}, a sale gets ${fmtMoney2(q.sell_price)} — ${q.venue}` +
        (Number.isFinite(q.price_age_min) ? `, ${q.price_age_min} min old` : '') + '. Each trade costs a €10 fee.';
  } catch (err) {
    gtLog.textContent = `Quote failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('gameTradeForm').addEventListener('submit', async e => {
  e.preventDefault();
  const side = document.getElementById('gtSide').value, isin = document.getElementById('gtIsin').value;
  const unit = document.getElementById('gtUnit').value;
  const amount = decimal(document.getElementById('gtAmount').value);
  if (!isin) return;
  if (unit !== 'all' && !(num(amount) > 0)) { gtLog.hidden = false; gtLog.textContent = 'Give a positive amount.'; return; }
  const what = unit === 'all' ? 'all held' : unit === 'eur' ? fmtMoney2(num(amount)) : `${amount} shares`;
  if (!confirm(`${side === 'buy' ? 'Buy' : 'Sell'} ${what} of ${gtName()} now, at the live price?`)) return;
  const btn = document.getElementById('gtGo');
  btn.disabled = true;
  gtLog.hidden = false;
  gtLog.textContent = 'Trading…';
  try {
    const t = await gtCall(`trade?portfolio=${encodeURIComponent(PORTFOLIO)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ side, isin, ...(unit === 'all' ? { all: true } : { [unit]: amount }) }) });
    if (!t.ok) { gtLog.textContent = gtRefusal(t); return; }
    gtLog.textContent = `${side === 'buy' ? 'Bought' : 'Sold'} ${t.shares.toLocaleString('de-DE')} × ${gtName()} ` +
      `at ${fmtMoney2(t.price)} (${t.venue}) · fee ${fmtMoney2(t.fee)}` +
      (t.tax ? ` · tax ${fmtMoney2(t.tax)}` : '') + ` · cash now ${fmtMoney2(t.cash)}`;
    reloadKeepingLog(gtLog);
  } catch (err) {
    gtLog.textContent = `Trade failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

/* ---------- new instrument ----------
   Opened by "+ New instrument…" in the add form. Two look-ups, through server.py's
   /instrument-search (add_instrument.py): Look up turns the name typed ("Porsche") into candidates
   with their ISINs; picking one fills name and ISIN and then asks Yahoo which symbols list that
   ISIN — the best guess goes in the symbol field, the rest are offered there. The sector starts at
   "Other" (Yahoo's own sector is only mentioned). Every field stays editable: check the symbol's name in the
   list, since Yahoo's ISIN search has been wrong before. Adding registers the instrument in
   registry and fetches its prices (via /instrument), which takes a few seconds; the page then
   knows it without a reload, and it is selected in the add form. */
const instDialog = document.getElementById('instDialog');
const fillOptions = (id, values) => document.getElementById(id).replaceChildren(...values.map(v => {
  const o = document.createElement('option');
  o.value = v.value ?? v;
  if (v.label) o.label = v.label;
  return o;
}));
function openInstrumentDialog() {
  ['instIsin', 'instSymbol', 'instName'].forEach(id => { document.getElementById(id).value = ''; });
  const groups = [...new Set([...INSTRUMENTS.values()].map(i => i.sector).filter(Boolean).concat('Other'))].sort();
  const sector = document.getElementById('instSector');
  sector.replaceChildren(...groups.map(g => new Option(g, g)), new Option('+ New sector…', NEW_SECTOR));
  sector.value = 'Other';
  document.getElementById('instCands').replaceChildren();
  document.getElementById('instMsg').textContent = '';
  fillOptions('instSymbols', []);
  instDialog.showModal();
  document.getElementById('instName').focus();
}
// "+ New sector…": a name for a group the map does not have yet, added to the list and picked
const NEW_SECTOR = '+new';
document.getElementById('instSector').addEventListener('change', e => {
  if (e.target.value !== NEW_SECTOR) return;
  const name = (prompt('Name of the new sector') || '').trim();
  if (!name) { e.target.value = 'Other'; return; }
  if (![...e.target.options].some(o => o.value === name)) e.target.insertBefore(new Option(name, name), e.target.lastChild);
  e.target.value = name;
});
// who opened the dialog: the Transactions tab's add row ('tx'), the watchlist's ('watch') or a
// game's "Trade now" ('game')
let INST_FOR = 'tx';
// however the dialog closes, an instrument select left on "+ New instrument…" goes back
instDialog.addEventListener('close', () => {
  const sel = document.getElementById('txIsin');
  if (sel.value === NEW_INSTRUMENT) sel.value = TX_ISIN_PREV;
  const watch = document.getElementById('watchIsin');
  if (watch.value === NEW_INSTRUMENT) watch.value = '';
  const game = document.getElementById('gtIsin');
  if (game.value === NEW_INSTRUMENT) game.value = GT_PREV;
  gtShowIsin();
});
['instClose', 'instCancel'].forEach(id =>
  document.getElementById(id).addEventListener('click', () => instDialog.close()));

async function instrumentSearch(kind, q) {
  const r = await fetch(`instrument-search?${kind}=${encodeURIComponent(q)}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(routeFailure(r));
  return r.json();
}
async function lookUpInstrument() {
  const q = document.getElementById('instName').value.trim();
  const box = document.getElementById('instCands'), msg = document.getElementById('instMsg');
  msg.textContent = '';
  if (!q) return;
  box.textContent = 'Searching…';
  try {
    const found = await instrumentSearch('find', q);
    if (!found.length) { box.textContent = 'Nothing found — enter ISIN and symbol yourself.'; return; }
    box.replaceChildren(...found.map(c => {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = `<b>${c.name}</b> <span class="muted">· ${c.type} · ${c.isin}</span>`;
      b.addEventListener('click', () => pickInstrument(c));
      return b;
    }));
  } catch (err) {
    box.textContent = '';
    msg.textContent = err.message === STALE_MSG ? STALE_MSG
      : `Look-up failed: ${err.message} — enter ISIN and symbol yourself.`;
  }
}
async function pickInstrument(c) {
  const box = document.getElementById('instCands'), msg = document.getElementById('instMsg');
  document.getElementById('instName').value = c.name;
  document.getElementById('instIsin').value = c.isin;
  box.textContent = `${c.name} · ${c.isin} — asking Yahoo for its symbol…`;
  try {
    const listings = await instrumentSearch('symbols', c.isin);
    fillOptions('instSymbols', listings.map(l => ({ value: l.symbol, label: `${l.exchange} · ${l.name}` })));
    if (!listings.length) {
      box.textContent = `${c.name} · ${c.isin} — Yahoo lists no symbol for it; enter one yourself.`;
      return;
    }
    const best = listings[0];
    document.getElementById('instSymbol').value = best.symbol;
    // Yahoo's sector is its own taxonomy, not this map's groups — mentioned, never filled in; the
    // field keeps "Other" until a group is picked by hand
    const sector = listings.map(l => l.sector).find(Boolean);
    box.textContent = `${c.name} · ${c.isin} — ${best.symbol} on ${best.exchange}` +
      (listings.length > 1 ? ` (${listings.length - 1} other listing${listings.length > 2 ? 's' : ''} in the symbol field)` : '') +
      (sector ? ` · Yahoo calls it ${sector}` : '');
  } catch (err) {
    box.textContent = '';
    msg.textContent = `Yahoo look-up failed: ${err.message} — enter the symbol yourself.`;
  }
}
document.getElementById('instLookup').addEventListener('click', lookUpInstrument);
// Enter in the name field looks it up, rather than submitting a half-filled form
document.getElementById('instName').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); lookUpInstrument(); }
});
document.getElementById('instForm').addEventListener('submit', async e => {
  e.preventDefault();
  const val = id => document.getElementById(id).value.trim();
  const btn = document.getElementById('instSubmit'), msg = document.getElementById('instMsg');
  msg.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Adding — fetching prices…';
  try {
    const r = await fetch('instrument', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isin: val('instIsin').toUpperCase(), symbol: val('instSymbol'),
                             name: val('instName'), sector: val('instSector') }) });
    if (!r.ok) {
      const text = (await r.text()).trim();
      throw new Error(text && !text.startsWith('<') ? text.split('\n').pop() : routeFailure(r));
    }
    const { instrument: inst } = await r.json();
    INSTRUMENTS.set(inst.id, inst);
    SOURCES.set(inst.id, { id: inst.id, source: 'yahoo', symbol: inst.symbol, quote_currency: inst.quote_currency });
    if (INST_FOR === 'watch') {                       // registered for the watchlist: add it there
      instDialog.close();
      postWatch({ add: inst.id });
      return;
    }
    if (INST_FOR === 'game') {                        // registered to trade: picked, ready to quote
      const game = document.getElementById('gtIsin');
      // after "+ New instrument…", ahead of the Held/All groups — a direct child of the picker, as
      // insertBefore needs (the third option sits inside a group)
      game.insertBefore(txOption(inst), game.children[2] || null);
      game.value = GT_PREV = inst.id;
      instDialog.close();
      return;
    }
    const sel = document.getElementById('txIsin');
    // in its alphabetical place among the others, after the two fixed entries at the top
    const label = inst.display || inst.name;
    const after = [...sel.options].slice(2).find(o => o.textContent.localeCompare(label) > 0);
    sel.insertBefore(txOption(inst), after || null);
    sel.value = TX_ISIN_PREV = inst.id;
    instDialog.close();
    prefillTxPrice();
  } catch (err) {
    msg.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add instrument';
  }
});

// Runs update_prices.py on whatever's serving this page — see server.py's update-prices
// route, the only thing here that isn't a plain static file. A reload afterwards is simpler and
// more honest than trying to invalidate every cache (SERIES_CACHE, AS_OF_CACHE, …) this page
// keeps: a fresh load re-fetches the CSVs the script just rewrote, the same way opening the page
// after running it by hand always has. Only this portfolio's instruments are fetched — what it holds,
// has ever held, watches, or benchmarks against (see update_prices.py --portfolio).
//
// Recorded here, in real wall-clock time, is the only place an actual fetch *time* exists at
// all — a stored close only ever carries the trading date. renderHeaderTotals reads this back to put
// a real hour:minute on the "Last update" stamp, but only trusts it for the trading day it was
// taken on (see there) — a page that's only ever loaded, never clicked Update, has none of this
// and the stamp just shows the date on its own.
const LAST_FETCH_KEY = 'portfolioviz.lastFetch';
document.getElementById('btnUpdatePrices').addEventListener('click', async () => {
  const btn = document.getElementById('btnUpdatePrices');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Updating…';
  try {
    const r = await fetch(`update-prices?portfolio=${encodeURIComponent(PORTFOLIO)}`, { method: 'POST' });
    const text = await r.text();
    if (!r.ok) throw new Error(text.trim().split('\n').pop() || `HTTP ${r.status}`);
    try { localStorage.setItem(LAST_FETCH_KEY, new Date().toISOString()); }
    catch { /* private browsing, storage disabled — the stamp just won't get a real time */ }
    btn.textContent = 'Done — reloading…';
    setTimeout(() => location.reload(), 500);
  } catch (err) {
    reportError('update prices', err);
    btn.disabled = false;
    btn.textContent = label;
  }
});

// A small, self-contained ticker: symbol + today's % against yesterday's close, a bare intraday
// sparkline (just the line and a 0% baseline — no gridlines, no date labels, no axis text), and
// a hover tip with the full name, today's level, and today's high/low. Reusable — call again with
// a different element id/symbol/name to add a second index; nothing here is specific to NDX.
//
// Deliberately outside the registry/prices pipeline every other price on this page goes
// through: fetched via server.py's /live-index route (a browser can't call Yahoo's chart API
// directly — no CORS allowance there, the same reason update_prices.py runs server-side rather
// than from here), and never written to the database or localStorage. A reload starts from nothing;
// while the tab stays open, it refetches every 5 minutes. A page served any other way (file://, a
// plain static server with no /live-index route) just fails quietly and shows nothing here.
const LIVE_INDEX_REFRESH_MS = 5 * 60 * 1000;
// One decimal below 1000, none at or above it — a fourth digit already says more than the
// fraction would ("999,5" is worth the decimal; "1.001" reads fine without one, and keeping it
// would just be "1.000,7"-style clutter on numbers already wide enough to read at a glance).
const fmtPoints = v => new Intl.NumberFormat('de-DE',
  { maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 1 }).format(v);

/* ---------- trading hours ----------
   Gates the *recurring* 5-minute refresh, not the one-off fetch on load — opening the page at 3am
   still shows whatever Yahoo's range=1d last had (its own last completed session, same as it
   would show live), but nothing then re-polls every 5 minutes overnight or across a weekend for a
   market that's obviously shut. Regular hours only, no holiday calendar — this is "don't hit
   Yahoo for no reason," not a trading calendar, and a stale holiday tick just sits there unpolled
   until the next real session picks it back up. Matched by Yahoo's own symbol suffix (the exact
   ticker every entry here already carries — see LIVE_TICKERS), first match wins.
   An unrecognised symbol (added via the edit dialog for an exchange not listed here) gets no
   restriction at all rather than a guessed window: wrongly silencing a market that's actually open
   is a worse failure than the occasional extra poll this is meant to avoid in the first place. */
const TRADING_HOURS = [
  { test: s => /\.DE$/.test(s), tz: 'Europe/Berlin', open: 9 * 60, close: 17 * 60 + 30 },      // Xetra
  { test: s => /\.(MU|F|SG|HM|DU|HA)$/.test(s), tz: 'Europe/Berlin', open: 8 * 60, close: 20 * 60 }, // gettex + regional German floors, wider hours than Xetra
  { test: s => /\.SW$/.test(s), tz: 'Europe/Zurich', open: 9 * 60, close: 17 * 60 + 30 },       // SIX
  { test: s => /\.L$/.test(s), tz: 'Europe/London', open: 8 * 60, close: 16 * 60 + 30 },        // LSE
  { test: s => /^\^(GDAXI|STOXX50E)$/.test(s), tz: 'Europe/Berlin', open: 9 * 60, close: 17 * 60 + 30 },
  { test: s => /^\^(IXIC|NDX|NDXT|SOX|GSPC|DJI|RUT)$/.test(s), tz: 'America/New_York', open: 9 * 60 + 30, close: 16 * 60 },
  // a bare symbol with no suffix and no ^ — every US stock/ETF ticker (GOOG, AAPL, ...) looks
  // like this, and every non-US one carries an exchange suffix instead, so this is the US catch-all.
  // Pre- to post-market: /live-index includes those bars for a US stock, and an index has none
  { test: s => !s.includes('.') && !s.startsWith('^'), tz: 'America/New_York', open: 4 * 60, close: 20 * 60 },
];
function isWithinTradingHours(symbol) {
  const spec = TRADING_HOURS.find(e => e.test(symbol));
  if (!spec) return true;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: spec.tz, hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return minutes >= spec.open && minutes < spec.close;
}

// Shared across every renderLiveIndex tile, not per-tile state: the x-axis is real epoch time
// (Yahoo's own timestamp unit, already comparable across timezones with no conversion), spanning
// the union of every tile's own session seen so far, rather than each tile stretching its own
// ticks to fill its own width. That's what makes a German session's afternoon and a US session's
// morning land on the same x pixel where the two actually overlap in wall-clock time — no
// hardcoded exchange hours needed, just plotting by when each tick really happened. A tile whose
// session hasn't started yet, or has already ended, simply draws inside a narrower slice of the
// shared width instead of the full 0–100. Every tile redraws whenever any tile's fetch grows the
// window, since a later-opening market widening the window shifts everyone else's own slice too.
//
// That union only holds within one trading day, though — `day` (a UTC-date string, coarse on
// purpose: this only has to tell weekday from weekend, not pin an exact rollover instant) tracks
// which one. Queried early on a US-hours ticker before the NYSE opens, Yahoo's range=1d hands back
// Friday's whole last session — by design (see refresh()'s own comment) — while a German ticker
// fetched at the same moment is already on Monday. Folding both into one min/max window used to
// stretch the axis across the entire elapsed weekend: Friday's session compressed to a sliver on
// the left, Monday's to a sliver on the right, blank in between. A tile that lands on an *older*
// day than the one already established here is left out of the window (and draws nothing, below)
// until its own next refresh rolls it onto the current day; a tile that lands on a *newer* one
// starts the window over, since the old day is no longer "now" for anyone.
const liveWindow = { start: null, end: null, day: null };
const liveRedraws = [];

function renderLiveIndex(elId, symbol, name) {
  const el = document.getElementById(elId);
  const gainEl = el.querySelector('.liveindex-gain');
  const statusEl = el.querySelector('.liveindex-status');
  const svg = el.querySelector('svg');
  const tip = document.getElementById('liveTip');
  // whichever card this tile actually lives in, not a hardcoded one — placeTip's math is
  // relative to wrapEl's own box, and #liveTip is only positioned correctly inside the same
  // positioned ancestor this tile lives in (see #liveFrame's own position:relative)
  const wrapEl = el.closest('.card');
  // ^-prefixed is Yahoo's own convention for an index — used here for the one thing that
  // differs in the hover tip below: an index has no currency to quote a level in ("Points"),
  // a real instrument does ("Price €…") — see priceLabel/fmtPrice there.
  const isIndex = symbol.startsWith('^');
  let latest = null;                      // stashed for the hover tip, below
  let pcts = [], times = [], base = null, last = null; // stashed for draw(), below
  let tileDay = null;                     // this tile's own last-fetched session — see liveWindow.day
  let prevToTime = null;                  // the last refresh's own latest tick — see updateStaleness
  let gainSign = '';                      // 'pos' / 'neg' for the badge while not stale

  async function refresh() {
    let data;
    try {
      const r = await fetch(`live-index?symbol=${encodeURIComponent(symbol)}`, { cache: 'no-store' });
      data = await r.json();
      if (data.error) throw new Error(data.error);
    } catch (err) {
      statusEl.textContent = 'UPDATE FAILED';
      statusEl.classList.add('failed');
      console.error('live index', err);
      return;
    }
    statusEl.textContent = 'LIVE';
    statusEl.classList.remove('failed');
    // indices, not just the values — fromTime/toTime below need the same two ticks' own
    // timestamps, not just their closes
    const openIdx = data.closes.findIndex(c => c != null);
    let lastIdx = -1;
    for (let i = data.closes.length - 1; i >= 0; i--) if (data.closes[i] != null) { lastIdx = i; break; }
    if (openIdx < 0 || lastIdx < 0) return;
    const open = data.closes[openIdx];
    last = data.closes[lastIdx];
    const highs = (data.highs || []).filter(v => v != null);
    const lows = (data.lows || []).filter(v => v != null);
    latest = {
      last, prevClose: data.previousClose, currency: data.currency,
      high: highs.length ? Math.max(...highs) : last,
      low: lows.length ? Math.min(...lows) : last,
      // the market's own open and the latest tick fetched, both in local time — see the hover
      // tip below. Not the browser's own clock: toTime is when this data was last *good* for,
      // which can trail a few minutes behind now while the tab sits between refreshes.
      fromTime: data.times[openIdx], toTime: data.times[lastIdx],
    };

    // The badge is the conventional "vs. yesterday's close" every ticker quotes, and the chart's
    // own 0% line now uses the same reference — they used to disagree on purpose (0% at today's
    // own first tick instead), which read as a contradiction whenever the market gapped at the
    // open: the badge could say +0.1% while the line visibly sat below its own zero, each one
    // correct by its own definition but not by the other's. One reference for both avoids that.
    // Falls back to today's own open only if Yahoo has no previous close to give.
    base = Number.isFinite(data.previousClose) ? data.previousClose : open;
    const gain = (last - base) / base * 100;
    gainEl.textContent = fmtPct(gain);
    gainSign = posNeg(gain);              // its colour, unless stale — see updateStaleness

    times = data.times;
    pcts = data.closes.map(c => c == null ? null : (c / base - 1) * 100);
    tileDay = new Date(latest.toTime * 1000).toISOString().slice(0, 10);
    let grew = false;
    if (liveWindow.day == null || tileDay > liveWindow.day) {
      // a genuinely newer day than anything seen yet — Friday's window (if any) is no longer
      // "now" for anyone, so start it over rather than stretch it across the gap
      liveWindow.start = null; liveWindow.end = null; liveWindow.day = tileDay;
      grew = true;
    }
    if (tileDay === liveWindow.day) {
      for (let i = 0; i < pcts.length; i++) {
        if (pcts[i] == null) continue;
        const t = times[i];
        if (liveWindow.start == null || t < liveWindow.start) { liveWindow.start = t; grew = true; }
        if (liveWindow.end == null || t > liveWindow.end) { liveWindow.end = t; grew = true; }
      }
    }
    // tileDay < liveWindow.day: this tile hasn't rolled over yet (its market isn't open today) —
    // leave the window alone and let draw() below skip this tile until its next refresh catches up
    // this tile's own slice of the shared window grew — every other tile's slice shifted too
    if (grew) liveRedraws.forEach(fn => fn()); else draw();
    updateStaleness();
    prevToTime = latest.toTime;
  }

  function draw() {
    const finite = pcts.filter(Number.isFinite);
    // stale relative to the shared window's own day (see liveWindow.day above): this tile's
    // market hasn't opened yet today, so its last-fetched session is still yesterday's (or
    // Friday's) — draw nothing rather than squeeze it into a sliver against a window it isn't
    // actually part of; the next refresh that rolls it onto today's day will redraw it for real
    if (!finite.length || liveWindow.start == null || tileDay !== liveWindow.day) { svg.replaceChildren(); return; }
    const lo = Math.min(...finite, 0), hi = Math.max(...finite, 0);
    const span = hi - lo || 1;
    const W = 100, H = 28, PAD = 2;
    const domain = liveWindow.end - liveWindow.start || 1;
    const x = t => (t - liveWindow.start) / domain * W;
    const y = v => H - PAD - (v - lo) / span * (H - 2 * PAD);
    const pts = pcts.map((v, i) => v == null ? null : [x(times[i]), y(v)]).filter(Boolean);
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
    svg.innerHTML =
      `<line x1="0" y1="${y(0).toFixed(1)}" x2="${W}" y2="${y(0).toFixed(1)}" class="zero"/>` +
      `<path d="${line}" class="line ${posNeg(last - base)}"/>`;
  }
  liveRedraws.push(draw);

  // Out of sync — the market this tracks has likely closed (or the fetch has been failing) —
  // means this refresh's own latest tick is the same one the last refresh already had, not "the
  // tick is more than N minutes old." Wall-clock age alone doesn't say that: a source with a
  // permanent, genuine delay (Yahoo's free feed is ~15-20 minutes behind on some EU exchanges,
  // even mid-session) would look just as "old" as a market that's actually closed, no matter what
  // threshold got picked. Whether *this* refresh brought anything new is the same question either
  // way — a delayed-but-live feed keeps advancing every 5 minutes same as a fast one, just with a
  // constant lag; a closed one stops advancing at all — so it needs no threshold, no per-market
  // calibration, and no timer of its own beyond refresh()'s own 5-minute one: prevToTime (set at
  // the end of refresh(), below) is compared against next time, once, right here.
  // Outside the market's regular hours the tile is stale outright, whatever the ticks say: before
  // the open, the badge is still the last session's change, which reads as today's otherwise.
  function updateStaleness() {
    if (!latest) return;
    const stale = !isWithinTradingHours(symbol) || (prevToTime != null && latest.toTime === prevToTime);
    el.classList.toggle('stale', stale);
    // stale, the badge loses its gain/loss colour along with the meaning of it
    gainEl.className = 'liveindex-gain' + (stale ? '' : ' ' + gainSign);
  }

  // epoch seconds (Yahoo's own timestamp unit) to the viewer's own local HH:MM — deliberately not
  // the market's own timezone: "NY starts at 15:30" is exactly the point, reading in whatever
  // clock the viewer already has open rather than one more timezone to convert in their head
  const localClock = ts => { const dt = new Date(ts * 1000); return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`; };

  el.addEventListener('pointerenter', e => {
    if (!latest) return;
    const gain = Number.isFinite(latest.prevClose) ? latest.last - latest.prevClose : NaN;
    const pct = Number.isFinite(latest.prevClose) ? gain / latest.prevClose * 100 : NaN;
    const fmtPrice = v => isIndex ? fmtPoints(v) : `${foreignSymbol(latest.currency || CCY)}${fmtPoints(v)}`;
    tip.innerHTML = `<div class="t">${name}</div>` +
      tipRow(isIndex ? 'Points' : 'Price', fmtPrice(latest.last)) +
      (Number.isFinite(gain)
        ? tipRow('Change', `${gain >= 0 ? '+' : ''}${fmtPoints(gain)} (${fmtPct(pct)})`, posNeg(gain)) : '') +
      tipRow('High', fmtPrice(latest.high)) +
      tipRow('Low', fmtPrice(latest.low)) +
      (Number.isFinite(latest.fromTime) && Number.isFinite(latest.toTime)
        ? `<div class="full">${localClock(latest.fromTime)} – ${localClock(latest.toTime)}</div>` : '');
    tip.classList.add('on');
    placeTip(tip, wrapEl, e);
  });
  el.addEventListener('pointermove', e => placeTip(tip, wrapEl, e));
  el.addEventListener('pointerleave', () => tip.classList.remove('on'));

  refresh();   // always once on load, even outside trading hours — see isWithinTradingHours
  // one interval: a refresh while the market is open, and outside it just the staleness check,
  // so a tile greys out at the close without another fetch (see updateStaleness above)
  const iv1 = setInterval(() => { if (isWithinTradingHours(symbol)) refresh(); else updateStaleness(); },
    LIVE_INDEX_REFRESH_MS);
  // handed back so rebuildLiveTickers() can tear a removed (or about-to-be-rebuilt) tile all the
  // way down — both its own timer and its slot in the shared liveRedraws array — rather than
  // leaving it fetching forever in the background for a tile no longer on the page
  return {
    destroy() {
      clearInterval(iv1);
      const i = liveRedraws.indexOf(draw);
      if (i >= 0) liveRedraws.splice(i, 1);
    },
  };
}

/* ---------- editable ticker list ----------
   Which symbols renderLiveIndex above ever runs for. localStorage only, like LABEL_OVERRIDES and
   SECTOR_COLOR_OVERRIDE — there's no server route to persist this anywhere else, and a per-viewer
   watchlist of markets to eyeball is exactly the kind of thing that doesn't need one. */
const LIVE_TICKERS_KEY = 'portfolioviz.liveTickers';
// EUNL.DE, not a made-up index ticker — the exact same MSCI World ETF this portfolio already
// tracks (the registry's price sources), so "World" here reads live and intraday the way the
// others do, rather than picking a different, unrelated instrument for the same name.
const DEFAULT_LIVE_TICKERS = [
  { label: 'World', symbol: 'EUNL.DE' },
  { label: 'IXIC', symbol: '^IXIC' },
  { label: 'NDX', symbol: '^NDX' },
  { label: 'NDXT', symbol: '^NDXT' },
  { label: 'SOX', symbol: '^SOX' },
  { label: 'GOOG', symbol: 'GOOG' },
];
let LIVE_TICKERS = DEFAULT_LIVE_TICKERS.map(t => ({ ...t }));
function loadLiveTickers() {
  try {
    const saved = localStorage.getItem(LIVE_TICKERS_KEY);
    if (saved != null) LIVE_TICKERS = JSON.parse(saved);
  } catch { /* malformed, or storage inaccessible — the six defaults stand in for it */ }
}
function saveLiveTickers() {
  try { localStorage.setItem(LIVE_TICKERS_KEY, JSON.stringify(LIVE_TICKERS)); }
  catch { /* private browsing, storage disabled — the list just won't survive a reload */ }
}

// Every tile is torn down and rebuilt from scratch on any change (add, remove — there's no
// in-place update) rather than patched: LIVE_TICKERS is short and this runs rarely (a manual edit,
// not a redraw loop), so the simplicity of "destroy everything, recreate everything" outweighs the
// cost of a full rebuild.
let LIVE_TILES = [];
function rebuildLiveTickers() {
  LIVE_TILES.forEach(t => t.destroy());
  LIVE_TILES = [];
  const list = document.getElementById('liveList');
  list.replaceChildren();
  LIVE_TICKERS.forEach((t, i) => {
    const id = `liveTicker${i}`;
    const tile = document.createElement('div');
    tile.className = 'tile liveindex';
    tile.id = id;
    tile.innerHTML =
      `<div class="liveindex-info">` +
        `<div class="liveindex-symbol">${t.label}</div>` +
        `<span class="liveindex-status">LIVE</span>` +
        `<div class="liveindex-gain"></div>` +
      `</div>` +
      `<svg class="liveindex-chart" viewBox="0 0 100 28" preserveAspectRatio="none"></svg>`;
    list.appendChild(tile);
    LIVE_TILES.push(renderLiveIndex(id, t.symbol, t.label));
  });
}

// The edit dialog itself: a plain list with move/delete buttons per row (see the HTML comment
// above #liveEditDialog) and an add form at the bottom. Re-filled on every open and every
// add/remove/move rather than kept in sync incrementally — the list is short enough that a full
// re-render is simpler and just as cheap as tracking which row changed. LIVE_TICKERS' own order is
// what rebuildLiveTickers() reads to lay out #liveList, so reordering here is reordering the strip.
function renderLiveEditRows() {
  const rows = document.getElementById('liveEditRows');
  const move = (i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= LIVE_TICKERS.length) return;
    [LIVE_TICKERS[i], LIVE_TICKERS[j]] = [LIVE_TICKERS[j], LIVE_TICKERS[i]];
    saveLiveTickers();
    rebuildLiveTickers();
    renderLiveEditRows();
  };
  rows.replaceChildren(...LIVE_TICKERS.map((t, i) => {
    const row = document.createElement('div');
    row.className = 'liveedit-row';
    row.innerHTML =
      // same ▲▼ glyphs the sortable table headers already use for their own caret, not a new
      // convention — disabled (not hidden) at either end so the row heights never shift as one
      // reaches the top or bottom
      `<span class="liveedit-move">` +
        `<button type="button" class="liveedit-up" title="Move up" aria-label="Move ${t.label} up" ${i === 0 ? 'disabled' : ''}>▲</button>` +
        `<button type="button" class="liveedit-down" title="Move down" aria-label="Move ${t.label} down" ${i === LIVE_TICKERS.length - 1 ? 'disabled' : ''}>▼</button>` +
      `</span>` +
      `<span class="liveedit-label">${t.label}</span>` +
      `<span class="liveedit-symbol">Y-${t.symbol}</span>` +
      `<button type="button" class="liveedit-del" title="Remove ${t.label}" aria-label="Remove ${t.label}">−</button>`;
    row.querySelector('.liveedit-up').addEventListener('click', () => move(i, -1));
    row.querySelector('.liveedit-down').addEventListener('click', () => move(i, 1));
    row.querySelector('.liveedit-del').addEventListener('click', () => {
      LIVE_TICKERS.splice(i, 1);
      saveLiveTickers();
      rebuildLiveTickers();
      renderLiveEditRows();
    });
    return row;
  }));
}
document.getElementById('liveEditOpen').addEventListener('click', () => {
  renderLiveEditRows();
  document.getElementById('liveEditDialog').showModal();
});
document.getElementById('liveEditClose').addEventListener('click', () => document.getElementById('liveEditDialog').close());
document.getElementById('liveEditDialog').addEventListener('click', e => {
  if (e.target.id === 'liveEditDialog') e.target.close();     // click the backdrop
});
function addLiveTicker() {
  const labelEl = document.getElementById('liveAddLabel');
  const symbolEl = document.getElementById('liveAddSymbol');
  const label = labelEl.value.trim();
  const symbol = symbolEl.value.trim();
  if (!label || !symbol) return;
  LIVE_TICKERS.push({ label, symbol });
  saveLiveTickers();
  rebuildLiveTickers();
  renderLiveEditRows();
  labelEl.value = '';
  symbolEl.value = '';
  labelEl.focus();
}
document.getElementById('liveAddBtn').addEventListener('click', addLiveTicker);
['liveAddLabel', 'liveAddSymbol'].forEach(id => document.getElementById(id).addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); addLiveTicker(); }
}));

loadLiveTickers();
rebuildLiveTickers();
