// GPU monitor frontend — dark AI-infrastructure dashboard.
// Pure JS, no external deps. Charts are self-drawn on Canvas.

(() => {
  "use strict";

  // ---- design tokens (read from CSS so JS never drifts from the stylesheet)
  const cssVar = (name) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  const TOKENS = {
    grid:       cssVar("--chart-grid"),
    axisText:   cssVar("--chart-axis"),
    crosshair:  cssVar("--chart-crosshair"),
    emptyText:  cssVar("--text-3"),
    series: [
      cssVar("--series-0"),
      cssVar("--series-1"),
      cssVar("--series-2"),
      cssVar("--series-3"),
      cssVar("--series-4"),
      cssVar("--series-5"),
      cssVar("--series-6"),
      cssVar("--series-7"),
      cssVar("--series-8"),
      cssVar("--series-9"),
      cssVar("--series-10"),
      cssVar("--series-11"),
    ],
  };

  // ---- DOM ----
  const $ = (id) => document.getElementById(id);
  const els = {
    cardsRow:        $("cardsRow"),
    noGpuNotice:     $("noGpuNotice"),
    interval:        $("interval"),
    toggleBtn:       $("toggleBtn"),
    clearBtn:        $("clearBtn"),
    exportBtn:       $("exportBtn"),
    procBody:        $("procBody"),
    kpiHint:         $("kpiHint"),
    chartScope:      $("chartScope"),
    historyPanel:    $("historyPanel"),
    histDate:        $("histDate"),
    histStart:       $("histStart"),
    histEnd:         $("histEnd"),
    histGpu:         $("histGpu"),
    histSource:      $("histSource"),
    histApply:       $("histApply"),
    histRefresh:     $("histRefresh"),
    histStatus:      $("histStatus"),

    statusPill:      $("statusPill"),
    statusText:      $("statusText"),
    tbGpus:          $("tbGpus"),
    tbDriver:        $("tbDriver"),
    tbLast:          $("tbLast"),
    tbCsv:           $("tbCsv"),
    footerDriver:    $("footerDriver"),
    footerBuild:     $("footerBuild"),

    navItems:        document.querySelectorAll(".nav-item"),

    chartUtilNow:    $("chartUtilNow"),
    chartMemNow:     $("chartMemNow"),
    chartPowerNow:   $("chartPowerNow"),
    chartTempNow:    $("chartTempNow"),

    sysCardsRow:     $("sysCardsRow"),
    sysChartScope:   $("sysChartScope"),
    sysScopeHint:    $("sysScopeHint"),
    sysChartCpuNow:  $("sysChartCpuNow"),
    sysChartMemNow:  $("sysChartMemNow"),
    sysChartDiskNow: $("sysChartDiskNow"),
    sysChartNetNow:  $("sysChartNetNow"),
  };

  // ---- app state ----
  const state = {
    available: false,
    running: false,
    autoStart: true,
    intervalMs: 1000,
    gpuNames: [],
    visible: new Set(),
    cards: [],
    gpuCharts: {},      // GPU charts only — visibility toggling must not leak
    sysCharts: {},      // system charts only — never clobbered by GPU series
    sysCards: null,
    sse: null,
    mode: "live",
    procSignature: "",
  };

  const allCharts = () => [
    ...Object.values(state.gpuCharts),
    ...Object.values(state.sysCharts),
  ];

  // ============================================================
  // Numeric helpers
  // ============================================================

  /** Round a raw step up to a "nice" 1 / 2 / 5 × 10^n value. */
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    const exp = Math.floor(Math.log10(raw));
    const mag = Math.pow(10, exp);
    const f = raw / mag;
    let nf;
    if (f <= 1) nf = 1;
    else if (f <= 2) nf = 2;
    else if (f <= 5) nf = 5;
    else nf = 10;
    return nf * mag;
  }

  /** Decimal places needed to render `step` without rounding collisions. */
  function decimalsFor(step) {
    if (step >= 1) return 0;
    if (step >= 0.1) return 1;
    if (step >= 0.01) return 2;
    return 3;
  }

  /**
   * Build a y-axis with evenly spaced "nice" ticks.
   * floorPad > 0 lifts the axis off zero (for metrics like temperature where
   * zero is meaningless); floorPad === null keeps the axis anchored at zero.
   */
  function buildScale(dataMin, dataMax, maxTicks = 5, minTop = 0, floorPad = null) {
    let hi = Number.isFinite(dataMax) && dataMax > 0 ? dataMax : 1;
    let lo = 0;
    if (floorPad != null && Number.isFinite(dataMin)) {
      lo = Math.max(0, dataMin - floorPad);
      const st = niceStep(Math.max(hi - lo, hi * 0.15) / maxTicks);
      lo = Math.floor(lo / st) * st;
      hi = Math.max(hi, lo + st);
    }
    if (hi < minTop) hi = minTop;
    const step = niceStep(Math.max(hi - lo, 1e-9) / maxTicks);
    const top = Math.ceil(hi / step) * step;
    const bottom = Math.floor(lo / step) * step;
    const ticks = [];
    // Guard against float drift when accumulating the step.
    for (let i = 0; bottom + i * step <= top + step * 1e-6; i++) {
      ticks.push(Number((bottom + i * step).toPrecision(12)));
    }
    return { min: bottom, max: top || step, step, ticks, decimals: decimalsFor(step) };
  }

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  // ============================================================
  // Canvas line chart
  // ============================================================
  class LineChart {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.opts = Object.assign({
        maxPoints: 1200,
        ymin: 0,
        ymax: null,            // fixed max (null = auto from data)
        minTop: 0,             // floor for the auto-scaled axis top
        floorPad: null,        // lift the axis off zero (null = keep at zero)
        windowSec: 300,
        minWindowSec: 15,      // never shrink the rolling axis below this
        maxSkewSec: 60,         // how far the data clock may lead the browser clock
        xMode: "rolling",      // "rolling" (live) | "fixed" (history)
        xMin: 0,
        xMax: 1,
        unit: "",              // axis unit label, e.g. "GB"
        axisFmt: (v) => String(v),
        valueFmt: (v) => String(v),
        legendEl: null,        // DOM container for the legend
        onLegendToggle: null,  // (index) => void
        hideSingleLegend: false,
        fillArea: "auto",      // "auto" (only when one curve is visible) | true | false
        maxBridge: 5,          // samples of missing data to bridge before breaking
      }, opts);

      this.series = [];
      this._legendBoxes = [];
      this._visibleCount = 0;
      this._hover = null;      // { px } while the pointer is over the plot
      this._pts = [];          // cached screen coords of the last draw
      this._plot = null;

      this._resizeBound = () => this._resize();
      window.addEventListener("resize", this._resizeBound);

      this._clickBound = (ev) => this._onLegendClick(ev);
      this._moveBound = (ev) => this._onPointerMove(ev);
      this._leaveBound = () => { this._hover = null; this._hideTip(); this.draw(); };
      canvas.addEventListener("click", this._clickBound);
      canvas.addEventListener("mousemove", this._moveBound);
      canvas.addEventListener("mouseleave", this._leaveBound);

      // Tooltip lives inside the plot container so it can be positioned freely.
      this.plotEl = canvas.parentElement;
      this.tip = document.createElement("div");
      this.tip.className = "chart-tip";
      this.tip.hidden = true;
      this.plotEl.appendChild(this.tip);

      // A ResizeObserver catches layout changes that never fire a window
      // resize (sidebar collapse, font swap, scrollbar appearing).
      if (typeof ResizeObserver !== "undefined") {
        this._ro = new ResizeObserver(() => this._resize());
        this._ro.observe(canvas);
      }

      this._resize();
    }

    setSeries(index, name, color, dash) {
      if (!this.series[index]) {
        this.series[index] = { name, color, dash: dash || [], points: [], visible: true };
      } else {
        if (name !== undefined) this.series[index].name = name;
        if (color) this.series[index].color = color;
        if (dash !== undefined) this.series[index].dash = dash || [];
      }
      return this.series[index];
    }

    push(index, x, y) {
      const s = this.setSeries(index);
      s.points.push({ x, y });
      if (s.points.length > this.opts.maxPoints) s.points.shift();
    }

    /** Replace a series' points wholesale (history mode). */
    setPoints(index, points) {
      const s = this.setSeries(index);
      s.points = points;
    }

    clear() {
      for (const s of this.series) if (s) s.points = [];
    }

    /** Timestamp of the newest point across all series (null if empty). */
    _newestX() {
      let newest = null;
      for (const s of this.series) {
        if (!s || !s.points.length) continue;
        const x = s.points[s.points.length - 1].x;
        if (newest == null || x > newest) newest = x;
      }
      return newest;
    }

    /** Timestamp of the oldest point across all series (null if empty). */
    _oldestX() {
      let oldest = null;
      for (const s of this.series) {
        if (!s || !s.points.length) continue;
        const x = s.points[0].x;
        if (oldest == null || x < oldest) oldest = x;
      }
      return oldest;
    }

    toggle(index, visible) {
      if (this.series[index]) this.series[index].visible = visible;
    }

    destroy() {
      window.removeEventListener("resize", this._resizeBound);
      this.canvas.removeEventListener("click", this._clickBound);
      this.canvas.removeEventListener("mousemove", this._moveBound);
      this.canvas.removeEventListener("mouseleave", this._leaveBound);
      if (this._ro) this._ro.disconnect();
    }

    _resize() {
      const dpr = window.devicePixelRatio || 1;
      const rect = this.canvas.getBoundingClientRect();
      const cssW = Math.max(1, Math.round(rect.width || this.canvas.clientWidth || 300));
      const cssH = Math.max(1, Math.round(rect.height || this.canvas.clientHeight || 200));
      const bw = Math.round(cssW * dpr);
      const bh = Math.round(cssH * dpr);
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw;
        this.canvas.height = bh;
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this._w = cssW;
      this._h = cssH;
      this.draw();
    }

    // ---- legend (drawn in the DOM, not on the canvas) ----
    _renderLegend() {
      const host = this.opts.legendEl;
      if (!host) return;
      const active = [];
      this.series.forEach((s, i) => { if (s && s.name) active.push({ s, i }); });
      const show = active.length > 1 || !this.opts.hideSingleLegend;
      host.style.display = show ? "" : "none";
      if (!show) {
        if (host.childElementCount) host.innerHTML = "";
        this._legendSig = null;
        return;
      }

      // Rebuild only when the set of entries changes; otherwise just refresh
      // the live values. Replacing nodes every second would swallow clicks.
      const sig = active.map((a) => `${a.i}:${a.s.name}:${a.s.visible ? 1 : 0}`).join("|");
      if (sig !== this._legendSig) {
        this._legendSig = sig;
        const frag = document.createDocumentFragment();
        for (const { s, i } of active) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "legend-item" + (s.visible ? "" : " is-off");
          item.dataset.index = String(i);
          item.title = `点击可隐藏/显示 ${s.fullName || s.name}`;

          const sw = document.createElement("span");
          sw.className = "swatch" + (s.dash && s.dash.length ? " dashed" : "");
          sw.style.color = s.color || TOKENS.series[0];

          const nm = document.createElement("span");
          nm.textContent = s.name;

          const lv = document.createElement("span");
          lv.className = "lv";

          item.append(sw, nm, lv);
          frag.appendChild(item);
        }
        host.innerHTML = "";
        host.appendChild(frag);
      }
      // Live values.
      let k = 0;
      for (const { s } of active) {
        const lv = host.children[k++];
        if (lv) lv.querySelector(".lv").textContent = this._latestText(s);
      }
    }

    _latestText(s) {
      for (let i = s.points.length - 1; i >= 0; i--) {
        const p = s.points[i];
        if (p.y != null && !Number.isNaN(p.y)) return this.opts.valueFmt(p.y);
      }
      return "—";
    }

    _onLegendClick(ev) {
      const host = this.opts.legendEl;
      if (!host) return;
      const item = ev.target.closest(".legend-item");
      if (!item || !host.contains(item)) return;
      const idx = Number(item.dataset.index);
      const s = this.series[idx];
      if (!s) return;
      if (this.opts.onLegendToggle) {
        this.opts.onLegendToggle(idx);
        return;
      }
      this.toggle(idx, !s.visible);
      this._renderLegend();
      this.draw();
    }

    // ---- pointer / tooltip ----
    _onPointerMove(ev) {
      const rect = this.canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const p = this._plot;
      if (!p || x < p.x0 - 8 || x > p.x1 + 8) {
        if (this._hover) { this._hover = null; this._hideTip(); this.draw(); }
        return;
      }
      this._hover = { px: x, py: y };
      this._showTip(x, y);
      this.draw();
    }

    _hideTip() {
      this.tip.hidden = true;
    }

    _showTip(px, py) {
      const rows = [];
      let stamp = null;
      for (const s of this.series) {
        if (!s || !s.visible) continue;
        const p = this._nearest(s.points, px);
        if (!p) continue;
        if (stamp === null) stamp = p.x;
        rows.push({ name: s.fullName || s.name, color: s.color, value: this.opts.valueFmt(p.y) });
      }
      if (!rows.length) { this._hideTip(); return; }

      const time = this.opts.xMode === "fixed"
        ? _fmtClock(stamp)
        : _fmtClock(stamp);
      this.tip.innerHTML =
        `<div class="tip-time">${escapeHtml(time)}</div>` +
        rows.map((r) =>
          `<div class="tip-row">` +
          `<span class="tip-dot" style="background:${r.color}"></span>` +
          `<span class="tip-name">${escapeHtml(r.name)}</span>` +
          `<span class="tip-val">${escapeHtml(r.value)}</span>` +
          `</div>`
        ).join("");
      this.tip.hidden = false;

      // Keep the tooltip inside the plot box.
      const box = this.plotEl.getBoundingClientRect();
      const tw = this.tip.offsetWidth;
      const th = this.tip.offsetHeight;
      let left = px + 14;
      if (left + tw > box.width - 4) left = px - tw - 14;
      if (left < 4) left = 4;
      let top = py - th / 2;
      top = clamp(top, 2, Math.max(2, box.height - th - 2));
      this.tip.style.left = left + "px";
      this.tip.style.top = top + "px";
    }

    _nearest(points, px) {
      const p = this._plot;
      if (!p || !points.length) return null;
      // points are sorted by x; binary search on screen x
      let lo = 0, hi = points.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this._xToPx(points[mid].x) < px) lo = mid + 1; else hi = mid;
      }
      const cands = [points[lo], points[lo - 1]].filter(Boolean);
      let best = null, bestD = Infinity;
      for (const c of cands) {
        if (c.y == null || Number.isNaN(c.y)) continue;
        const d = Math.abs(this._xToPx(c.x) - px);
        if (d < bestD) { bestD = d; best = c; }
      }
      return best;
    }

    // ---- drawing ----
    draw() {
      const ctx = this.ctx;
      const w = this._w, h = this._h;
      if (!w || !h) return;
      ctx.clearRect(0, 0, w, h);

      const padL = 46, padR = 14, padT = 16, padB = 24;
      const plotW = Math.max(10, w - padL - padR);
      const plotH = Math.max(10, h - padT - padB);
      const x0 = padL, x1 = padL + plotW, y0 = padT, y1 = padT + plotH;

      // ---- x window ----
      let xMin, xMax;
      if (this.opts.xMode === "fixed") {
        xMin = this.opts.xMin;
        xMax = this.opts.xMax;
      } else {
        // The right edge is the newest sample we actually hold, NOT the
        // browser clock. The panel is served to other machines on the LAN,
        // and if their clock differs from the server's by even a minute the
        // samples fall outside a browser-clock window and the chart looks
        // empty. Anchoring on the data keeps the curve on screen.
        const newest = this._newestX();
        const now = Date.now() / 1000;
        const edge = newest != null ? Math.max(newest, now - this.opts.maxSkewSec) : now;
        xMax = edge;
        // Shrink the window while the series is still young, so a freshly
        // started panel shows the data it has instead of a mostly blank
        // five-minute axis. Once there is enough history the full window
        // is used.
        const oldest = this._oldestX();
        const span = oldest != null ? Math.max(xMax - oldest, 1) : this.opts.windowSec;
        const win = Math.min(this.opts.windowSec, Math.max(span, this.opts.minWindowSec));
        xMin = xMax - win;
      }
      if (!(xMax > xMin)) xMax = xMin + 1;

      // ---- y scale ----
      const visible = this.series.filter((s) => s && s.visible && s.points.length);
      let dataMax = -Infinity, dataMin = Infinity;
      for (const s of visible) {
        for (const p of s.points) {
          if (p.y == null || Number.isNaN(p.y)) continue;
          if (p.y > dataMax) dataMax = p.y;
          if (p.y < dataMin) dataMin = p.y;
        }
      }
      if (!Number.isFinite(dataMax)) { dataMax = 1; dataMin = 0; }

      let scale;
      if (this.opts.ymax != null) {
        const step = niceStep(this.opts.ymax / 5);
        const top = Math.ceil(this.opts.ymax / step) * step;
        const ticks = [];
        for (let i = 0; i * step <= top + step * 1e-6; i++) {
          ticks.push(Number((i * step).toPrecision(12)));
        }
        scale = { min: 0, max: top, step, ticks, decimals: decimalsFor(step) };
      } else {
        scale = buildScale(dataMin, dataMax, 5, this.opts.minTop, this.opts.floorPad);
      }

      const yToPx = (y) => y1 - ((y - scale.min) / (scale.max - scale.min)) * plotH;
      const xToPx = (x) => x0 + ((x - xMin) / (xMax - xMin)) * plotW;
      this._xToPx = xToPx;
      this._plot = { x0, x1, y0, y1, xMin, xMax };

      // ---- grid + y axis ----
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textBaseline = "middle";
      ctx.textAlign = "right";
      ctx.lineWidth = 1;

      for (const t of scale.ticks) {
        const py = Math.round(yToPx(t)) + 0.5;
        const isBase = t === scale.min;
        ctx.strokeStyle = isBase ? TOKENS.axisText : TOKENS.grid;
        ctx.beginPath();
        ctx.moveTo(x0, py);
        ctx.lineTo(x1, py);
        ctx.stroke();
        ctx.fillStyle = TOKENS.axisText;
        ctx.fillText(this.opts.axisFmt(t, scale.decimals), x0 - 8, py);
      }

      // ---- x axis ----
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = TOKENS.axisText;
      for (const xt of this._xTicks(xMin, xMax)) {
        const px = xToPx(xt.t);
        if (px < x0 - 2 || px > x1 + 2) continue;
        ctx.fillText(xt.label, clamp(px, x0 + 12, x1 - 12), y1 + 7);
      }

      // unit hint, top-left inside the plot
      if (this.opts.unit) {
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillStyle = TOKENS.emptyText;
        ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(this.opts.unit, x0 + 2, y0 - 12);
        ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      }

      // ---- series ----
      const hasData = visible.length > 0;
      // The area fill only reads well with a single curve; with several it
      // stacks into a solid block and hides the lines it is meant to support.
      const fillArea = this.opts.fillArea === true ||
        (this.opts.fillArea !== false && visible.length === 1);
      this._visibleCount = visible.length;
      for (const s of visible) {
        this._drawSeries(s, xMin, xMax, xToPx, yToPx, x0, x1, y0, y1, fillArea);
      }

      if (!hasData) {
        ctx.fillStyle = TOKENS.emptyText;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = '12px system-ui, -apple-system, sans-serif';
        ctx.fillText("等待数据…", (x0 + x1) / 2, (y0 + y1) / 2);
      }

      // ---- crosshair ----
      if (this._hover && this._hover.px >= x0 && this._hover.px <= x1) {
        const cx = Math.round(this._hover.px) + 0.5;
        ctx.strokeStyle = TOKENS.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, y0);
        ctx.lineTo(cx, y1);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      this._renderLegend();
    }

    _xTicks(xMin, xMax) {
      const out = [];
      if (this.opts.xMode === "fixed") {
        const span = xMax - xMin;
        const step = niceStep(span / 5);
        for (let t = Math.ceil(xMin / step) * step; t <= xMax + 1e-6; t += step) {
          out.push({ t, label: _fmtClock(t) });
        }
        return out;
      }
      // rolling: label relative to the newest sample ("now")
      const now = xMax;
      const span = xMax - xMin;
      const candidates = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
      let step = candidates[candidates.length - 1];
      for (const c of candidates) { if (span / c <= 6) { step = c; break; } }
      for (let t = now; t >= xMin - 1e-6; t -= step) {
        const off = Math.round(now - t);
        out.push({ t, label: off === 0 ? "现在" : _fmtSpan(off) });
      }
      return out;
    }

    /** Draw one series: smooth curve, gradient fill, end dot, gap bridging. */
    _drawSeries(s, xMin, xMax, xToPx, yToPx, x0, x1, y0, y1, fillArea) {
      const ctx = this.ctx;
      const pts = s.points.filter(
        (p) => p.x >= xMin - 1 && p.x <= xMax + 1 && p.y != null && !Number.isNaN(p.y)
      );
      if (!pts.length) return;

      // Split into runs of consecutive samples (a run breaks where data is
      // missing). Short gaps are bridged with a straight segment so a single
      // dropped reading never shatters the curve.
      const runs = [];
      let run = [];
      let gapLen = 0;
      for (const p of s.points) {
        if (p.x < xMin - 1 || p.x > xMax + 1) continue;
        const broken = p.y == null || Number.isNaN(p.y);
        if (broken) {
          gapLen++;
          continue;
        }
        if (run.length && gapLen > this.opts.maxBridge) {
          runs.push(run);
          run = [];
        } else if (gapLen && run.length) {
          // bridge: keep the run going, the missing samples are skipped
        }
        run.push(p);
        gapLen = 0;
      }
      if (run.length) runs.push(run);

      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
      ctx.clip();

      // ---- area fill under the whole curve ----
      // Only when a single curve is on screen: stacking one translucent
      // gradient per series turns an 8-GPU chart into an opaque blob and
      // the lines themselves become unreadable.
      const all = runs.flat();
      if (all.length > 1 && fillArea) {
        const grad = ctx.createLinearGradient(0, y0, 0, y1);
        grad.addColorStop(0, hexAlpha(s.color, 0.22));
        grad.addColorStop(1, hexAlpha(s.color, 0.0));
        ctx.beginPath();
        ctx.moveTo(xToPx(all[0].x), y1);
        _tracePath(ctx, all, xToPx, yToPx);
        ctx.lineTo(xToPx(all[all.length - 1].x), y1);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
      }

      // ---- strokes ----
      // Fewer pixels per line when several curves share the plot, otherwise
      // eight 2px strokes bleed into each other.
      ctx.lineWidth = this._visibleCount > 1 ? 1.4 : 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = s.color;
      ctx.setLineDash(s.dash || []);
      for (const r of runs) {
        if (r.length === 1) {
          ctx.beginPath();
          ctx.arc(xToPx(r[0].x), yToPx(r[0].y), 2.2, 0, Math.PI * 2);
          ctx.fillStyle = s.color;
          ctx.fill();
          continue;
        }
        ctx.beginPath();
        _tracePath(ctx, r, xToPx, yToPx);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // ---- leading dot on the newest sample ----
      const last = all[all.length - 1];
      if (last) {
        const px = xToPx(last.x), py = yToPx(last.y);
        ctx.beginPath();
        ctx.arc(px, py, 3.4, 0, Math.PI * 2);
        ctx.fillStyle = s.color;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = "rgba(10,12,16,0.85)";
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ---- canvas path helpers ----

  /**
   * Trace a monotone-cubic path through the points. Monotone interpolation
   * never overshoots, so the curve cannot invent peaks that aren't in the data.
   */
  function _tracePath(ctx, pts, xToPx, yToPx) {
    const n = pts.length;
    if (n === 0) return;
    if (n === 1) {
      ctx.moveTo(xToPx(pts[0].x), yToPx(pts[0].y));
      return;
    }
    if (n === 2) {
      ctx.moveTo(xToPx(pts[0].x), yToPx(pts[0].y));
      ctx.lineTo(xToPx(pts[1].x), yToPx(pts[1].y));
      return;
    }

    const dx = [], slope = [];
    for (let i = 0; i < n - 1; i++) {
      dx[i] = pts[i + 1].x - pts[i].x;
      slope[i] = dx[i] === 0 ? 0 : (pts[i + 1].y - pts[i].y) / dx[i];
    }
    const m = new Array(n);
    m[0] = slope[0];
    m[n - 1] = slope[n - 2];
    for (let i = 1; i < n - 1; i++) {
      m[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
    }
    for (let i = 0; i < n - 1; i++) {
      if (slope[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / slope[i];
      const b = m[i + 1] / slope[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        m[i] = tau * a * slope[i];
        m[i + 1] = tau * b * slope[i];
      }
    }

    ctx.moveTo(xToPx(pts[0].x), yToPx(pts[0].y));
    for (let i = 0; i < n - 1; i++) {
      const x0 = pts[i].x, y0 = pts[i].y;
      const x1 = pts[i + 1].x, y1 = pts[i + 1].y;
      const h = (x1 - x0) / 3;
      ctx.bezierCurveTo(
        xToPx(x0 + h), yToPx(y0 + m[i] * h),
        xToPx(x1 - h), yToPx(y1 - m[i + 1] * h),
        xToPx(x1), yToPx(y1)
      );
    }
  }

  function hexAlpha(hex, alpha) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex).trim());
    if (!m) return hex;
    const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function _fmtClock(epoch) {
    const d = new Date(epoch * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function _fmtSpan(sec) {
    if (sec < 60) return `${sec} 秒`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  }

  // ============================================================
  // Health thresholds
  // ============================================================
  // severity: 0=neutral 1=ok 2=warn 3=crit — take the worst of the three
  function severityUtil(u) {
    if (u == null) return 0;
    if (u >= 95) return 3;
    if (u >= 80) return 2;
    if (u >= 30) return 1;
    return 0;
  }
  function severityMem(pct) {
    if (pct == null) return 0;
    if (pct >= 95) return 3;
    if (pct >= 85) return 2;
    if (pct >= 70) return 1;
    return 0;
  }
  function severityTemp(t) {
    if (t == null) return 0;
    if (t >= 90) return 3;
    if (t >= 80) return 2;
    if (t >= 70) return 1;
    return 0;
  }
  function severitySysPct(p) {
    if (p == null) return 0;
    if (p >= 90) return 3;
    if (p >= 80) return 2;
    if (p >= 65) return 1;
    return 0;
  }
  function severityToLevel(s) { return ["neutral", "ok", "warn", "crit"][s] || "neutral"; }

  // Severity 0..3 → Chinese label for the system cards.
  const SYS_STATE_TEXT = ["空闲", "正常", "偏高", "严重"];

  // Severity 0..3 → Chinese label for the GPU cards.
  const GPU_STATE_TEXT = ["空闲", "正常", "偏高", "严重"];

  // ============================================================
  // GPU cards
  // ============================================================
  function makeCard(sample) {
    const root = document.createElement("article");
    root.className = "gpu-card";
    root.dataset.level = "neutral";
    root.dataset.selected = "false";
    root.dataset.hidden = "false";
    root.setAttribute("role", "button");
    root.setAttribute("tabindex", "0");
    root.setAttribute("aria-pressed", "false");
    root.title = `聚焦 GPU ${sample.index}（再次点击恢复全部）`;
    root.addEventListener("click", () => focusGpu(sample.index));
    root.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        focusGpu(sample.index);
      }
    });
    root.innerHTML = `
      <div class="gpu-card-head">
        <div class="name-block">
          <div class="gpu-card-tag">GPU ${sample.index}</div>
          <div class="gpu-card-name">${escapeHtml(sample.name)}</div>
        </div>
        <span class="gpu-card-state"><span class="dot"></span><span class="state-text">—</span></span>
      </div>
      <div class="gpu-card-kpi">
        <span class="value">—</span><span class="unit">%</span>
        <span class="cap">使用率</span>
      </div>
      <div class="gpu-bar"><div class="gpu-bar-fill" style="width:0%"></div></div>
      <dl class="kv-grid kv-grid-gpu">
        <div class="kv kv-wide"><dt class="k">显存</dt><dd class="v col-mem">—</dd></div>
        <div class="kv"><dt class="k">功耗</dt><dd class="v col-power">—</dd></div>
        <div class="kv"><dt class="k">温度</dt><dd class="v col-temp">—</dd></div>
      </dl>
    `;
    return {
      root,
      stateText: root.querySelector(".state-text"),
      kpiValue:  root.querySelector(".value"),
      barFill:   root.querySelector(".gpu-bar-fill"),
      mem:       root.querySelector(".col-mem"),
      power:     root.querySelector(".col-power"),
      temp:      root.querySelector(".col-temp"),
    };
  }

  function updateCard(refs, sample) {
    const totalMb = sample.mem_total_mb || 0;
    const usedMb = sample.mem_used_mb;
    const memPct = totalMb > 0 && usedMb != null
      ? Math.min(100, usedMb / totalMb * 100)
      : null;
    const u = sample.util_pct;
    const t = sample.temp_c;

    const sev = Math.max(severityUtil(u), severityMem(memPct), severityTemp(t));
    const level = severityToLevel(sev);
    refs.root.dataset.level = level;
    refs.stateText.textContent = GPU_STATE_TEXT[sev];

    refs.kpiValue.textContent = u != null ? Math.round(u).toString() : "—";
    // The bar tracks the headline number (utilization), not a different metric.
    refs.barFill.style.width = u != null ? `${clamp(u, 0, 100).toFixed(1)}%` : "0%";

    const usedGB = usedMb != null ? (usedMb / 1024).toFixed(1) : "—";
    const totalGB = totalMb > 0 ? (totalMb / 1024).toFixed(1) : "—";
    refs.mem.textContent = totalGB === "—" ? `${usedGB} GB` : `${usedGB} / ${totalGB} GB`;
    // Hover the value to see which number is which.
    refs.mem.title = totalGB === "—"
      ? "已用显存"
      : `已用 ${usedGB} GB / 总量 ${totalGB} GB`;
    const memLevel = severityToLevel(severityMem(memPct));
    refs.mem.className = "v col-mem" +
      (memLevel === "warn" ? " warn" : memLevel === "crit" ? " crit" : "");

    refs.power.textContent = sample.power_w != null ? `${sample.power_w.toFixed(1)} W` : "—";
    refs.power.className = "v col-power";

    refs.temp.textContent = t != null ? `${t} °C` : "—";
    const tLevel = severityToLevel(severityTemp(t));
    refs.temp.className = "v col-temp" + (tLevel === "warn" ? " warn" : tLevel === "crit" ? " crit" : "");
  }

  // ============================================================
  // System cards
  // ============================================================
  function makeSysCards() {
    const refs = {};
    refs.cpu = makeSysCard({
      tag: "CPU", cap: "使用率", unit: "%",
      kv: [["核心数", "—"], ["频率", "—"]],
      extraBottom: true,
    });
    refs.mem = makeSysCard({
      tag: "内存", cap: "使用率", unit: "%",
      kv: [["已用", "—"], ["总量", "—"]],
    });
    refs.disk = makeSysCard({
      tag: "磁盘", cap: "使用率", unit: "%",
      kv: [["已用", "—"], ["剩余", "—"]],
    });
    refs.net = makeSysCard({
      tag: "网络", cap: "吞吐", unit: "MB/s",
      isNetwork: true,
    });
    els.sysCardsRow.appendChild(refs.cpu.root);
    els.sysCardsRow.appendChild(refs.mem.root);
    els.sysCardsRow.appendChild(refs.disk.root);
    els.sysCardsRow.appendChild(refs.net.root);
    return refs;
  }

  function makeSysCard({ tag, cap, unit, kv, extraBottom, isNetwork }) {
    const root = document.createElement("article");
    root.className = "sys-card";
    root.dataset.level = "neutral";
    let bottomHtml = "";
    if (extraBottom) bottomHtml = `<div class="cpu-cores"></div>`;
    if (isNetwork) {
      bottomHtml = `<dl class="kv-grid cols-2">
        <div class="kv"><dt class="k">下行</dt><dd class="v rx">—</dd></div>
        <div class="kv"><dt class="k">上行</dt><dd class="v tx">—</dd></div>
      </dl>`;
    }
    root.innerHTML = `
      <div class="sys-card-head">
        <span class="sys-card-tag">${tag}</span>
        <span class="sys-card-state"><span class="dot"></span><span class="state-text">—</span></span>
      </div>
      <div class="sys-kpi">
        <span class="value">—</span><span class="unit">${unit}</span>
        <span class="cap">${cap}</span>
      </div>
      <div class="sys-bar"><div class="sys-bar-fill" style="width:0%"></div></div>
      ${isNetwork ? bottomHtml : `<dl class="kv-grid cols-2">${
        kv.map(([k, v]) => `<div class="kv"><dt class="k">${k}</dt><dd class="v">${v}</dd></div>`).join("")
      }</dl>`}
      ${extraBottom ? bottomHtml : ""}
    `;
    return {
      root,
      stateText: root.querySelector(".state-text"),
      kpiValue:  root.querySelector(".value"),
      barFill:   root.querySelector(".sys-bar-fill"),
      kvCells:   [...root.querySelectorAll(".kv-grid .v")],
      kvLabels:  (kv || []).map(([k]) => k),
      cores:     root.querySelector(".cpu-cores"),
      netRx:     root.querySelector(".v.rx"),
      netTx:     root.querySelector(".v.tx"),
    };
  }

  function updateSysCards(refs, sys) {
    if (!sys || !refs) return;

    // ---- CPU ----
    {
      const sev = severitySysPct(sys.cpu_pct);
      refs.cpu.root.dataset.level = severityToLevel(sev);
      refs.cpu.stateText.textContent = SYS_STATE_TEXT[sev];
      refs.cpu.kpiValue.textContent = sys.cpu_pct != null ? Math.round(sys.cpu_pct) : "—";
      refs.cpu.barFill.style.width =
        sys.cpu_pct != null ? `${clamp(sys.cpu_pct, 0, 100).toFixed(1)}%` : "0%";

      const cores = sys.cpu_per_core || [];
      if (refs.cpu.cores) {
        const binned = binCoreLoad(cores, CORE_COLS);
        if (refs.cpu.cores.children.length !== binned.length) {
          refs.cpu.cores.innerHTML = binned.map(() => `<div class="core"></div>`).join("");
        }
        [...refs.cpu.cores.children].forEach((el, i) => {
          el.style.height = `${Math.max(2, (binned[i] / 100) * 30).toFixed(1)}px`;
        });
      }
      refs.cpu.kvCells.forEach((cell, i) => {
        const label = refs.cpu.kvLabels[i];
        if (label === "核心数") cell.textContent = cores.length ? String(cores.length) : "—";
        else if (label === "频率") {
          cell.textContent = sys.cpu_freq_mhz != null ? `${Math.round(sys.cpu_freq_mhz)} MHz` : "—";
        }
      });
    }

    // ---- Memory ----
    {
      const sev = severitySysPct(sys.mem_pct);
      refs.mem.root.dataset.level = severityToLevel(sev);
      refs.mem.stateText.textContent = SYS_STATE_TEXT[sev];
      refs.mem.kpiValue.textContent = sys.mem_pct != null ? Math.round(sys.mem_pct) : "—";
      refs.mem.barFill.style.width =
        sys.mem_pct != null ? `${clamp(sys.mem_pct, 0, 100).toFixed(1)}%` : "0%";
      refs.mem.kvCells.forEach((cell, i) => {
        const label = refs.mem.kvLabels[i];
        if (label === "已用" && sys.mem_used_mb != null) {
          cell.textContent = `${(sys.mem_used_mb / 1024).toFixed(1)} GB`;
        } else if (label === "总量" && sys.mem_total_mb != null) {
          cell.textContent = `${(sys.mem_total_mb / 1024).toFixed(1)} GB`;
        }
      });
    }

    // ---- Disk ----
    {
      const sev = severitySysPct(sys.disk_pct);
      refs.disk.root.dataset.level = severityToLevel(sev);
      refs.disk.stateText.textContent = SYS_STATE_TEXT[sev];
      refs.disk.kpiValue.textContent = sys.disk_pct != null ? Math.round(sys.disk_pct) : "—";
      refs.disk.barFill.style.width =
        sys.disk_pct != null ? `${clamp(sys.disk_pct, 0, 100).toFixed(1)}%` : "0%";
      refs.disk.kvCells.forEach((cell, i) => {
        const label = refs.disk.kvLabels[i];
        if (label === "已用" && sys.disk_used_gb != null) {
          cell.textContent = `${sys.disk_used_gb.toFixed(1)} GB`;
        } else if (label === "剩余" && sys.disk_total_gb != null && sys.disk_used_gb != null) {
          cell.textContent = `${(sys.disk_total_gb - sys.disk_used_gb).toFixed(1)} GB`;
        }
      });
    }

    // ---- Network (no thresholds; always live) ----
    {
      refs.net.root.dataset.level = "neutral";
      refs.net.stateText.textContent = "实时";
      const rx = sys.net_rx_mb_s || 0;
      const tx = sys.net_tx_mb_s || 0;
      refs.net.kpiValue.textContent = rx.toFixed(2);
      // Bar shows download throughput against the combined traffic ceiling.
      const peak = Math.max(rx, tx);
      refs.net.barFill.style.width = peak > 0 ? `${(rx / peak * 100).toFixed(1)}%` : "0%";
      if (refs.net.netRx) refs.net.netRx.textContent = `${rx.toFixed(2)} MB/s`;
      if (refs.net.netTx) refs.net.netTx.textContent = `${tx.toFixed(2)} MB/s`;
    }
  }

  // Number of columns in the per-core strip. 24 fits a card at any width and
  // stays readable on a 4-core box as well as a 256-core server.
  const CORE_COLS = 24;
  const CORE_COLS_MIN = 8;   // never draw fewer bars than this

  /**
   * Bin per-core load into `cols` buckets, keeping the peak of each bucket.
   * Peak (not average) because a single saturated core is what an operator
   * needs to see — averaging hides it.
   */
  function binCoreLoad(cores, cols) {
    if (!cores.length) return [];
    if (cores.length <= cols) return cores.map((c) => clamp(c || 0, 0, 100));
    const out = [];
    const size = cores.length / cols;
    for (let i = 0; i < cols; i++) {
      const from = Math.floor(i * size);
      const to = Math.max(from + 1, Math.floor((i + 1) * size));
      let peak = 0;
      for (let j = from; j < to && j < cores.length; j++) {
        const v = cores[j] || 0;
        if (v > peak) peak = v;
      }
      out.push(clamp(peak, 0, 100));
    }
    return out;
  }

  // ============================================================
  // Process table
  // ============================================================
  function renderProcessTable(samples) {
    const rows = [];
    for (const s of samples) {
      for (const p of (s.processes || [])) {
        rows.push({
          gpu: s.index,
          pid: p.pid,
          name: p.name,
          mem: p.used_mem_mb == null ? "—" : `${p.used_mem_mb} MB`,
        });
      }
    }
    rows.sort((a, b) => a.gpu - b.gpu || a.pid - b.pid);

    const sig = rows.map((r) => `${r.gpu}:${r.pid}:${r.name}:${r.mem}`).join("|");
    if (sig === state.procSignature) return;   // avoid rebuilding every tick
    state.procSignature = sig;

    if (!rows.length) {
      els.procBody.innerHTML =
        `<tr class="empty-row"><td colspan="4">没有正在运行的进程</td></tr>`;
      return;
    }
    els.procBody.innerHTML = rows.map((r) =>
      `<tr>
        <td class="col-gpu">GPU ${r.gpu}</td>
        <td class="col-pid">${r.pid}</td>
        <td class="col-name">${escapeHtml(r.name)}</td>
        <td class="col-mem" style="text-align:right">${r.mem}</td>
      </tr>`
    ).join("");
  }

  // ============================================================
  // Charts
  // ============================================================
  const pctAxis = (v, d) => `${Number(v).toFixed(d)}%`;
  const pctValue = (v) => `${Math.round(v)}%`;
  const gbAxis = (v, d) => Number(v).toFixed(d);
  const gbValue = (v) => `${v.toFixed(1)} GB`;
  const wattAxis = (v, d) => Number(v).toFixed(d);
  const wattValue = (v) => `${v.toFixed(1)} W`;
  const degAxis = (v, d) => `${Number(v).toFixed(d)}°`;
  const degValue = (v) => `${Math.round(v)} °C`;
  const netAxis = (v, d) => Number(v).toFixed(d);
  const netValue = (v) => `${v.toFixed(2)} MB/s`;

  function setupCharts() {
    const common = { onLegendToggle: toggleGpu, maxPoints: 1200 };

    state.gpuCharts.util = new LineChart($("chartUtil"), {
      ...common, ymin: 0, ymax: 100, unit: "%",
      axisFmt: pctAxis, valueFmt: pctValue,
      legendEl: $("legendUtil"),
    });
    state.gpuCharts.mem = new LineChart($("chartMem"), {
      ...common, ymin: 0, ymax: null, unit: "GB",
      axisFmt: gbAxis, valueFmt: gbValue,
      legendEl: $("legendMem"),
    });
    state.gpuCharts.power = new LineChart($("chartPower"), {
      ...common, ymin: 0, ymax: null, unit: "W",
      axisFmt: wattAxis, valueFmt: wattValue,
      legendEl: $("legendPower"),
    });
    state.gpuCharts.temp = new LineChart($("chartTemp"), {
      ...common, ymin: 0, ymax: null, minTop: 30, floorPad: 15, unit: "°C",
      axisFmt: degAxis, valueFmt: degValue,
      legendEl: $("legendTemp"),
    });

    // System charts are single-owner: they never share series indices with
    // the GPU charts, so toggling a GPU can never blank them.
    // Their axes auto-scale (still anchored at zero) so a metric that sits at
    // 4% doesn't collapse into a flat line along the baseline.
    const sysCommon = { hideSingleLegend: true, maxPoints: 1200 };
    state.sysCharts.cpu = new LineChart($("chartSysCpu"), {
      ...sysCommon, ymin: 0, ymax: null, minTop: 25, unit: "%",
      axisFmt: pctAxis, valueFmt: pctValue,
      legendEl: $("legendSysCpu"),
    });
    state.sysCharts.mem = new LineChart($("chartSysMem"), {
      ...sysCommon, ymin: 0, ymax: null, minTop: 25, unit: "%",
      axisFmt: pctAxis, valueFmt: pctValue,
      legendEl: $("legendSysMem"),
    });
    state.sysCharts.disk = new LineChart($("chartSysDisk"), {
      ...sysCommon, ymin: 0, ymax: null, minTop: 10, unit: "%",
      axisFmt: pctAxis, valueFmt: pctValue,
      legendEl: $("legendSysDisk"),
    });
    state.sysCharts.net = new LineChart($("chartSysNet"), {
      ...sysCommon, ymin: 0, ymax: null, unit: "MB/s",
      axisFmt: netAxis, valueFmt: netValue,
      legendEl: $("legendSysNet"),
    });

    state.sysCharts.cpu.setSeries(0, "CPU", TOKENS.series[0]);
    state.sysCharts.mem.setSeries(0, "内存", TOKENS.series[0]);
    state.sysCharts.disk.setSeries(0, "磁盘", TOKENS.series[0]);
    state.sysCharts.net.setSeries(0, "下行", TOKENS.series[0]);
    state.sysCharts.net.setSeries(1, "上行", TOKENS.series[1]);

    // The Network chart has two series, so it keeps a real legend; the
    // single-series charts surface their value in the card header instead.
    state.sysCharts.net.opts.hideSingleLegend = false;
    state.sysCharts.net.opts.onLegendToggle = null;   // local toggle only
  }

  // ============================================================
  // GPU selection — KPI cards and legends share one visible set
  // ============================================================
  function focusGpu(i) {
    const alreadyOnly = state.visible.size === 1 && state.visible.has(i);
    state.visible = alreadyOnly
      ? new Set(state.gpuNames.map((_, k) => k))
      : new Set([i]);
    applyVisibility();
  }

  function toggleGpu(i) {
    const next = new Set(state.visible);
    if (next.has(i)) {
      if (next.size === 1) return;   // never blank every chart
      next.delete(i);
    } else {
      next.add(i);
    }
    state.visible = next;
    applyVisibility();
  }

  function resetVisibility() {
    state.visible = new Set(state.gpuNames.map((_, i) => i));
    applyVisibility();
  }

  function applyVisibility() {
    const focused = state.visible.size === 1;
    state.gpuNames.forEach((_, i) => {
      const on = state.visible.has(i);
      // Only GPU charts participate — system charts keep their own series.
      for (const chart of Object.values(state.gpuCharts)) chart.toggle(i, on);
      const card = state.cards[i];
      if (!card) return;
      card.root.dataset.hidden = on ? "false" : "true";
      const sel = on && focused;
      card.root.dataset.selected = sel ? "true" : "false";
      card.root.setAttribute("aria-pressed", sel ? "true" : "false");
    });

    const n = state.gpuNames.length;
    if (n <= 1) {
      els.chartScope.textContent = "";
    } else if (state.visible.size === n) {
      els.chartScope.textContent = `全部 ${n} 张显卡`;
    } else if (state.visible.size === 1) {
      const [i] = [...state.visible];
      els.chartScope.textContent = `仅 GPU ${i} · 再次点击卡片恢复`;
    } else {
      const picked = [...state.visible].sort((a, b) => a - b).map((i) => `GPU ${i}`);
      els.chartScope.textContent = picked.join(" / ");
    }

    for (const chart of allCharts()) chart.draw();
  }

  // Colours are a categorical ramp; past the ramp we vary the dash pattern.
  const DASHES = [[], [5, 3], [2, 3], [8, 3, 2, 3]];

  function shortGpuName(name) {
    const s = String(name || "")
      .replace(/^NVIDIA\s+/i, "")
      .replace(/^GeForce\s+/i, "")
      .trim();
    return s.length > 20 ? s.slice(0, 19) + "…" : s;
  }

  function wireChartSeries() {
    state.gpuNames.forEach((name, i) => {
      const color = TOKENS.series[i % TOKENS.series.length];
      const dash = DASHES[Math.floor(i / TOKENS.series.length) % DASHES.length];
      // The legend shows only "GPU n" — with 8 cards the full model name
      // pushed the legend onto three rows and squeezed the plot area. The
      // model name stays available as the tooltip.
      const label = `GPU ${i}`;
      const full = `GPU ${i} · ${shortGpuName(name)}`;
      // GPU charts only — this must never touch the system charts.
      for (const chart of Object.values(state.gpuCharts)) {
        chart.setSeries(i, label, color, dash);
        const s = chart.series[i];
        if (s) s.fullName = full;
      }
    });
  }

  function pushChartSamples(samples, tsEpoch, redraw = true) {
    const x = Number.isFinite(tsEpoch) ? tsEpoch : Date.now() / 1000;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (i >= state.gpuNames.length) break;
      state.gpuCharts.util.push(i,  x, s.util_pct);
      state.gpuCharts.mem.push(i,   x, s.mem_used_mb == null ? null : s.mem_used_mb / 1024);
      state.gpuCharts.power.push(i, x, s.power_w);
      state.gpuCharts.temp.push(i,  x, s.temp_c);
    }
    if (redraw) for (const chart of Object.values(state.gpuCharts)) chart.draw();
  }

  function pushSysChartSample(sys, tsEpoch, redraw = true) {
    if (!sys) return;
    const x = Number.isFinite(tsEpoch) ? tsEpoch : Date.now() / 1000;
    state.sysCharts.cpu.push(0,  x, sys.cpu_pct);
    state.sysCharts.mem.push(0,  x, sys.mem_pct);
    state.sysCharts.disk.push(0, x, sys.disk_pct);
    state.sysCharts.net.push(0,  x, sys.net_rx_mb_s);
    state.sysCharts.net.push(1,  x, sys.net_tx_mb_s);
    if (redraw) for (const chart of Object.values(state.sysCharts)) chart.draw();
  }

  function clearCharts() {
    for (const chart of allCharts()) { chart.clear(); chart.draw(); }
  }

  // ============================================================
  // Server API
  // ============================================================
  async function fetchStatus() {
    const r = await fetch("/api/status");
    return await r.json();
  }

  /**
   * Show the server's front-end build hash in the sidebar.
   * If this number changes after a refresh, the new code really is live.
   */
  async function loadBuildId() {
    if (!els.footerBuild) return;
    try {
      const r = await (await fetch("/api/build")).json();
      els.footerBuild.textContent = r.build || "—";
    } catch {
      els.footerBuild.textContent = "—";
    }
  }

  async function postJSON(url, body) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) throw new Error((await r.json()).detail || `HTTP ${r.status}`);
    return await r.json();
  }

  // ============================================================
  // SSE
  // ============================================================
  function setConnectionState(stateName) {
    els.statusPill.className =
      "status-pill " + ({
        connected: "ok", connecting: "connecting", disconnected: "crit",
      }[stateName] || "warn");
    els.statusText.textContent = ({
      connected: "推流中", connecting: "连接中", disconnected: "已断开",
    }[stateName] || "—");
  }

  function connectSSE() {
    if (state.sse) state.sse.close();
    setConnectionState("connecting");
    const es = new EventSource("/api/stream");
    state.sse = es;
    es.onopen = () => setConnectionState("connected");
    es.onerror = () => setConnectionState("disconnected");
    es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "hello") { state.intervalMs = msg.interval_ms; return; }
      handleSample(msg);
    };
  }

  function handleSample(payload, opts = {}) {
    const { redraw = true, updateUi = true } = opts;
    const samples = payload.samples || [];
    const sys = payload.sys || null;

    // Chart data is pushed first and must never depend on DOM card updates
    // succeeding — a failure there used to stall the entire pipeline.
    pushChartSamples(samples, payload.ts_epoch, redraw);
    pushSysChartSample(sys, payload.ts_epoch, redraw);

    if (!updateUi) return;

    els.tbLast.textContent = (payload.ts || "").slice(11, 19) || "—";

    for (let i = 0; i < samples.length && i < state.cards.length; i++) {
      updateCard(state.cards[i], samples[i]);
    }
    renderProcessTable(samples);

    // Current readouts. A single visible GPU shows its own value; with
    // several visible we show an aggregate and say which one it is.
    if (samples.length) {
      const visible = samples.filter((_, i) => state.visible.has(i));
      const pool = visible.length ? visible : samples;
      const single = pool.length === 1;
      const sum = (fn) => pool.reduce((a, s) => {
        const v = fn(s);
        return v == null ? a : a + v;
      }, 0);
      const max = (fn) => pool.reduce((a, s) => {
        const v = fn(s);
        return v != null && v > a ? v : a;
      }, -Infinity);
      const has = (fn) => pool.some((s) => fn(s) != null);

      const util = single ? pool[0].util_pct : max((s) => s.util_pct);
      const mem  = single ? pool[0].mem_used_mb : sum((s) => s.mem_used_mb);
      const pw   = single ? pool[0].power_w : sum((s) => s.power_w);
      const tmp  = single ? pool[0].temp_c : max((s) => s.temp_c);

      const tag = single ? "" : (pool.length === samples.length ? "Σ " : "max ");
      const hint = tag ? `${tag.trim()}（${pool.length} 张显卡）` : "";
      setReadout(els.chartUtilNow, has((s) => s.util_pct) ? tag + pctValue(util) : null, hint);
      setReadout(els.chartMemNow, has((s) => s.mem_used_mb) ? tag + gbValue(mem / 1024) : null, hint);
      setReadout(els.chartPowerNow, has((s) => s.power_w) ? tag + wattValue(pw) : null, hint);
      setReadout(els.chartTempNow, tmp === -Infinity ? null : tag + degValue(tmp), hint);
    }

    if (sys) {
      updateSysCards(state.sysCards, sys);
      setReadout(els.sysChartCpuNow, sys.cpu_pct == null ? null : pctValue(sys.cpu_pct));
      setReadout(els.sysChartMemNow, sys.mem_pct == null ? null : pctValue(sys.mem_pct));
      setReadout(els.sysChartDiskNow, sys.disk_pct == null ? null : pctValue(sys.disk_pct));
      setReadout(els.sysChartNetNow, sys.net_rx_mb_s == null ? null : netValue(sys.net_rx_mb_s));
    }
  }

  function setReadout(el, text, title) {
    if (!el) return;
    el.textContent = text == null ? "—" : text;
    el.classList.toggle("is-empty", text == null);
    if (title) el.title = title;
    else el.removeAttribute("title");
  }

  // ============================================================
  // Controls
  // ============================================================
  async function onToggle() {
    try {
      const r = state.running
        ? await postJSON("/api/control/stop")
        : await postJSON("/api/control/start");
      state.running = r.running;
      applyToggleButton();
    } catch (e) { alert(e.message); }
  }

  function applyToggleButton() {
    els.toggleBtn.textContent = state.running ? "暂停" : "继续";
    els.statusText.textContent = state.running ? "推流中" : "已暂停";
    if (state.available) {
      els.statusPill.className = "status-pill " + (state.running ? "ok" : "warn");
    }
  }

  async function onIntervalChange() {
    const v = parseInt(els.interval.value, 10);
    try {
      const r = await postJSON("/api/control/interval", { interval_ms: v });
      state.intervalMs = r.interval_ms;
    } catch (e) { alert(e.message); }
  }

  async function onClear() {
    try {
      await postJSON("/api/control/clear");
      clearCharts();
    } catch (e) { alert(e.message); }
  }

  // The server parses timestamps as naive local time, and the CSV stores
  // local time too — so send local time, not toISOString() (which is UTC and
  // would shift the window by the UTC offset).
  function toLocalIso(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
           `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  async function onExport() {
    const end = new Date();
    const start = new Date(end.getTime() - 3600 * 1000);
    const url = `/api/export?start=${encodeURIComponent(toLocalIso(start))}` +
                `&end=${encodeURIComponent(toLocalIso(end))}`;
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  // ============================================================
  // Mode switching: live ↔ history
  // ============================================================
  function setMode(next) {
    if (next !== "live" && next !== "history") return;
    if (state.mode === next) return;
    state.mode = next;
    document.body.dataset.mode = next;
    els.navItems.forEach((el) => {
      el.classList.toggle("active", el.dataset.nav === next);
    });
    if (next === "history") {
      els.historyPanel.hidden = false;
      enterHistory();
    } else {
      els.historyPanel.hidden = true;
      enterLive();
    }
  }

  function enterHistory() {
    if (state.sse) { state.sse.close(); state.sse = null; }
    setConnectionState("disconnected");
    for (const chart of allCharts()) chart.clear();
    for (const chart of allCharts()) chart.draw();
    state.visible = new Set(state.gpuNames.map((_, i) => i));
    for (const chart of allCharts()) chart.opts.xMode = "fixed";
    // The host cards keep showing live values in history mode, so say so —
    // otherwise they look like the numbers for the queried day.
    if (els.sysScopeHint) els.sysScopeHint.textContent = "实时快照（非历史值）";
    refreshHistoryDates().then(() => {
      if (els.histDate.value) runHistoryQuery();
    });
  }

  function enterLive() {
    for (const chart of allCharts()) {
      chart.opts.xMode = "rolling";
      chart.clear();
    }
    state.visible = new Set(state.gpuNames.map((_, i) => i));
    if (els.sysScopeHint) els.sysScopeHint.textContent = "实时快照";
    applyVisibility();
    rehydrateLive();
    connectSSE();
  }

  async function rehydrateLive() {
    try {
      const hist = await (await fetch("/api/history")).json();
      const pts = hist.points || [];
      pts.forEach((p, i) =>
        handleSample(p, { redraw: false, updateUi: i === pts.length - 1 })
      );
      for (const chart of allCharts()) chart.draw();
    } catch {}
  }

  // ============================================================
  // History query
  // ============================================================
  function fmtBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  async function refreshHistoryDates() {
    els.histStatus.textContent = "正在查询日期…";
    els.histStatus.classList.remove("error");
    const source = els.histSource.value;
    document.body.dataset.histSource = source;
    const url = source === "system" ? "/api/system/history_dates" : "/api/history_dates";
    try {
      const r = await (await fetch(url)).json();
      const files = r.files || [];
      els.histDate.innerHTML = files.map((f) =>
        `<option value="${f.date}">${f.date} · ${fmtBytes(f.size_bytes)} · ${f.row_count} 行</option>`
      ).join("");
      if (files.length) els.histDate.value = files[0].date;
      if (files.length === 0) {
        els.histStatus.textContent = "没有可用的历史文件";
        els.histStatus.classList.add("error");
        els.histApply.disabled = true;
        return;
      }
      els.histApply.disabled = false;

      const isGpu = source === "gpu";
      els.histGpu.disabled = !isGpu;
      if (isGpu) {
        const names = state.gpuNames;
        els.histGpu.innerHTML =
          `<option value="">全部（${names.length}）</option>` +
          names.map((n, i) => `<option value="${i}">GPU ${i} · ${shortGpuName(n)}</option>`).join("");
      } else {
        els.histGpu.innerHTML = `<option value="">不适用</option>`;
        els.histGpu.value = "";
      }
      els.histStart.value = "";
      els.histEnd.value = "";
      els.histStatus.textContent = `找到 ${files.length} 个文件`;
    } catch (e) {
      els.histStatus.textContent = "无法读取日期列表：" + e.message;
      els.histStatus.classList.add("error");
    }
  }

  async function runHistoryQuery() {
    const date = els.histDate.value;
    if (!date) {
      els.histStatus.textContent = "请先选择日期";
      els.histStatus.classList.add("error");
      return;
    }
    const start = els.histStart.value || "";
    const end = els.histEnd.value || "";
    const gpu = els.histGpu.value;
    const source = els.histSource.value;
    document.body.dataset.histSource = source;
    const qs = new URLSearchParams({ date });
    if (start) qs.set("start", start);
    if (end) qs.set("end", end);
    if (source === "gpu" && gpu !== "") qs.set("gpu", gpu);

    const endpoint = source === "system" ? "/api/system/history_query" : "/api/history_query";

    els.histStatus.textContent = "正在查询…";
    els.histStatus.classList.remove("error");
    els.histApply.disabled = true;
    try {
      const data = await (await fetch(`${endpoint}?${qs}`)).json();
      const parseNum = (v) => (v === "" || v == null ? null : Number(v));
      const parseInt_ = (v) => (v === "" || v == null ? null : parseInt(v, 10));

      let xMin = 0, xMax = 1;

      if (source === "system") {
        const cpu = [], mem = [], disk = [], rx = [], tx = [];
        for (const row of data.rows || []) {
          const ts = Date.parse(row.timestamp_iso) / 1000;
          if (!Number.isFinite(ts)) continue;
          cpu.push({ x: ts, y: parseNum(row.cpu_pct) });
          mem.push({ x: ts, y: parseNum(row.mem_pct) });
          disk.push({ x: ts, y: parseNum(row.disk_pct) });
          rx.push({ x: ts, y: parseNum(row.net_rx_mb_s) });
          tx.push({ x: ts, y: parseNum(row.net_tx_mb_s) });
        }
        for (const a of [cpu, mem, disk, rx, tx]) a.sort((p, q) => p.x - q.x);
        if (cpu.length) { xMin = cpu[0].x; xMax = cpu[cpu.length - 1].x; }

        state.sysCharts.cpu.setPoints(0, cpu);
        state.sysCharts.mem.setPoints(0, mem);
        state.sysCharts.disk.setPoints(0, disk);
        state.sysCharts.net.setPoints(0, rx);
        state.sysCharts.net.setPoints(1, tx);
      } else {
        const buckets = new Map();
        for (const row of data.rows || []) {
          const ts = Date.parse(row.timestamp_iso) / 1000;
          if (!Number.isFinite(ts)) continue;
          const gi = parseInt_(row.gpu_index);
          if (gi == null) continue;
          if (!buckets.has(gi)) buckets.set(gi, []);
          buckets.get(gi).push({
            x: ts,
            util_pct: parseNum(row.util_pct),
            mem_used_mb: parseInt_(row.mem_used_mb),
            power_w: parseNum(row.power_w),
            temp_c: parseInt_(row.temp_c),
          });
        }
        const xs = [];
        for (const arr of buckets.values()) {
          arr.sort((p, q) => p.x - q.x);
          xs.push(arr[0].x, arr[arr.length - 1].x);
        }
        if (xs.length) { xMin = Math.min(...xs); xMax = Math.max(...xs); }

        state.gpuNames.forEach((_, i) => {
          const arr = buckets.get(i) || [];
          state.gpuCharts.util.setPoints(i, arr.map((p) => ({ x: p.x, y: p.util_pct })));
          state.gpuCharts.mem.setPoints(i, arr.map((p) => ({
            x: p.x, y: p.mem_used_mb == null ? null : p.mem_used_mb / 1024,
          })));
          state.gpuCharts.power.setPoints(i, arr.map((p) => ({ x: p.x, y: p.power_w })));
          state.gpuCharts.temp.setPoints(i, arr.map((p) => ({ x: p.x, y: p.temp_c })));
        });
      }

      for (const chart of allCharts()) {
        chart.opts.xMin = xMin;
        chart.opts.xMax = xMax || (xMin + 1);
        chart.draw();
      }

      const lo = data.start.slice(11, 16);
      const hi = data.end.slice(11, 16);
      const truncated = data.truncated ? " · 已抽样" : "";
      const label = source === "system" ? "系统" : (gpu === "" ? "全部显卡" : `GPU ${gpu}`);
      els.histStatus.textContent =
        `${data.row_count} 行 · ${date} ${lo}–${hi} · ${label}${truncated}`;
      els.histStatus.classList.remove("error");
      els.chartScope.textContent = `${date} ${lo}–${hi} · ${label}`;
      els.sysChartScope.textContent = els.chartScope.textContent;
    } catch (e) {
      els.histStatus.textContent = "查询失败：" + e.message;
      els.histStatus.classList.add("error");
    } finally {
      els.histApply.disabled = false;
    }
  }

  // ============================================================
  // Init
  // ============================================================
  function applyStatus(s) {
    // A card can be enumerated but yield no samples (driver in a bad state,
    // device busy at the NVML level). Treat "no names" as "no GPU" so the
    // panel never shows empty GPU blocks.
    const hasGpu = !!(s.available && s.gpu_names && s.gpu_names.length);
    state.available = hasGpu;
    // Drives CSS that removes the GPU cluster / charts / process table.
    document.body.dataset.gpu = hasGpu ? "on" : "off";
    state.running = s.running;
    state.intervalMs = s.interval_ms;
    state.gpuNames = s.gpu_names || [];
    state.autoStart = s.auto_start !== false;

    els.tbDriver.textContent = s.driver_version || "—";
    els.footerDriver.textContent = s.driver_version || "—";
    els.tbGpus.textContent = s.gpu_count != null
      ? `${s.gpu_count} 张显卡`
      : "—";
    els.tbCsv.textContent = s.current_csv ? s.current_csv.split(/[/\\]/).pop() : "—";

    if (!state.sysCards) state.sysCards = makeSysCards();

    els.toggleBtn.disabled = false;
    applyToggleButton();

    if (!hasGpu) {
      els.noGpuNotice.hidden = false;
      // The GPU CSV has no rows without a card, so history must fall back to
      // the system log — otherwise the panel is a blank page.
      els.histSource.querySelector('option[value="gpu"]').disabled = true;
      els.histSource.value = "system";
      els.cardsRow.innerHTML = "";
      state.cards = [];
      if (!state.running) {
        els.statusText.textContent = "空闲";
        els.statusPill.className = "status-pill warn";
      }
      return;
    }

    els.noGpuNotice.hidden = true;
    els.histSource.querySelector('option[value="gpu"]').disabled = false;
    els.statusText.textContent = state.running ? "推流中" : "已暂停";
    els.statusPill.className = "status-pill " + (state.running ? "ok" : "warn");

    if (state.cards.length !== state.gpuNames.length) {
      els.cardsRow.innerHTML = "";
      state.cards = state.gpuNames.map((name, i) => {
        const refs = makeCard({ index: i, name });
        els.cardsRow.appendChild(refs.root);
        return refs;
      });
      wireChartSeries();
      resetVisibility();
    }

    const selectable = state.gpuNames.length > 1;
    els.cardsRow.dataset.selectable = selectable ? "true" : "false";
    els.kpiHint.hidden = !selectable;
  }

  async function bootstrap() {
    setupCharts();

    els.toggleBtn.addEventListener("click", onToggle);
    els.interval.addEventListener("change", onIntervalChange);
    els.clearBtn.addEventListener("click", onClear);
    els.exportBtn.addEventListener("click", onExport);
    els.histApply.addEventListener("click", runHistoryQuery);
    els.histRefresh.addEventListener("click", () => refreshHistoryDates());
    els.histSource.addEventListener("change", () => refreshHistoryDates());
    els.navItems.forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        const m = el.dataset.nav;
        if (m === "live" || m === "history") setMode(m);
        else if (m === "settings") alert("暂无设置项。");
      });
    });

    let status;
    try { status = await fetchStatus(); }
    catch (e) { alert("无法连接服务器：" + e.message); return; }
    applyStatus(status);
    loadBuildId();

    connectSSE();

    if (status.available) {
      try {
        const hist = await (await fetch("/api/history")).json();
        const pts = hist.points || [];
        pts.forEach((p, i) =>
          handleSample(p, { redraw: false, updateUi: i === pts.length - 1 })
        );
        for (const chart of allCharts()) chart.draw();
      } catch {}
    }

    if (!status.running && state.autoStart) onToggle();
  }

  // Redraw once a second so the live window keeps scrolling.
  setInterval(() => {
    if (state.mode !== "live") return;
    for (const chart of allCharts()) chart.draw();
  }, 1000);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
