import { useEffect, useMemo, useRef } from "react";
import type { ChinaGoldPayload } from "@workspace/api-client-react";
import {
  ColorType,
  createChart,
  AreaSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";

// The simple view answers one question: is China's money pointing gold up or
// down, and for how long. Rule (from the video): the 3-month % change in PBoC
// lending to banks, moved 3 months forward. Above zero = up signal for gold
// in that month, below zero = down signal.

const LAG = 3;
const WINDOW = 3;
const UP = "#22C55E";
const DOWN = "#EF4444";
const GOLD = "#FBBF24";

type Sign = 1 | -1;

const monthKey = (ts: number) => {
  const d = new Date(ts * 1000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
const keyLabel = (k: number) =>
  new Date(Date.UTC(Math.floor(k / 12), k % 12, 1)).toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
const keyStartTs = (k: number) => Math.floor(Date.UTC(Math.floor(k / 12), k % 12, 1) / 1000);
const keyEndTs = (k: number) => Math.floor(Date.UTC(Math.floor(k / 12), (k % 12) + 1, 0) / 1000);

interface Signal {
  sign: Sign;
  chinaChange: number; // % change behind this month's signal
}

export function useChinaGoldSignal(payload: ChinaGoldPayload | undefined) {
  return useMemo(() => {
    if (!payload) return null;
    const lend = payload.pbocLendingHistory;
    const gold = payload.goldHistory;
    if (lend.length < WINDOW + 2 || gold.length === 0) return null;

    // gold-month key -> signal (from the China month LAG months earlier)
    const sig = new Map<number, Signal>();
    for (let i = WINDOW; i < lend.length; i++) {
      const prev = lend[i - WINDOW]!.cnyT;
      if (prev <= 0) continue;
      const chg = (lend[i]!.cnyT / prev - 1) * 100;
      sig.set(monthKey(lend[i]!.time) + LAG, { sign: chg >= 0 ? 1 : -1, chinaChange: chg });
    }
    const keys = [...sig.keys()].sort((a, b) => a - b);
    const lastKey = keys[keys.length - 1]!;

    const lastGold = gold[gold.length - 1]!;
    const nowKey = Math.min(monthKey(payload.goldDataThrough ?? lastGold.time), lastKey);
    const now = sig.get(nowKey);
    if (!now) return null;

    // The run of same-sign months that contains "now".
    let runStart = nowKey;
    while (sig.get(runStart - 1)?.sign === now.sign) runStart--;
    let runEnd = nowKey;
    while (sig.get(runEnd + 1)?.sign === now.sign) runEnd++;
    const flipsAfter = runEnd < lastKey; // a known flip inside the data
    const nextSign = flipsAfter ? sig.get(runEnd + 1)!.sign : null;

    // Gold since the run began (last price before the run's first month).
    let goldAtRunStart: number | null = null;
    for (const p of gold) {
      if (p.time < keyStartTs(runStart)) goldAtRunStart = p.value;
      else break;
    }
    const goldSince = goldAtRunStart ? (lastGold.value / goldAtRunStart - 1) * 100 : null;

    // Track record since 2021: gold's change over the 3 months ending in the
    // signal month, split by signal.
    const goldAtMonthEnd = new Map<number, number>();
    for (const p of gold) goldAtMonthEnd.set(monthKey(p.time), p.value);
    const rec = { up: { hit: 0, n: 0 }, down: { hit: 0, n: 0 } };
    const fromKey = 2021 * 12;
    for (const k of keys) {
      if (k < fromKey || k >= monthKey(lastGold.time)) continue;
      const a = goldAtMonthEnd.get(k - LAG);
      const b = goldAtMonthEnd.get(k);
      if (a == null || b == null) continue;
      const s = sig.get(k)!.sign;
      const bucket = s === 1 ? rec.up : rec.down;
      bucket.n++;
      if (b > a) bucket.hit++;
    }

    // China's next print (month after the last China data month) lands
    // around the 10th–15th of the month after that.
    const lastChinaKey = lastKey - LAG;
    const nextPrintKey = lastChinaKey + 2;

    // The latest China reading (what the newest data says).
    const latestChina = sig.get(lastKey)!;

    return {
      sig,
      lastKey,
      nowKey,
      now,
      runStart,
      runEnd,
      flipsAfter,
      nextSign,
      goldSince,
      rec,
      nextPrintKey,
      latestChina,
      lastGold,
    };
  }, [payload]);
}

export function ChinaGoldSignalBanner({
  s,
  detail,
  onToggle,
}: {
  s: NonNullable<ReturnType<typeof useChinaGoldSignal>>;
  detail: boolean;
  onToggle: () => void;
}) {
  const up = s.now.sign === 1;
  const color = up ? UP : DOWN;
  const word = up ? "UP" : "DOWN";
  const followed = s.goldSince != null && (up ? s.goldSince > 0 : s.goldSince < 0);
  const pct = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%`;
  const upRate = s.rec.up.n ? Math.round((s.rec.up.hit / s.rec.up.n) * 100) : null;
  const downRate = s.rec.down.n ? Math.round((s.rec.down.hit / s.rec.down.n) * 100) : null;

  return (
    <div
      className="px-3 sm:px-5 py-3 flex-shrink-0"
      style={{ borderBottom: "1px solid hsl(230 10% 12%)", fontFamily: "'Inter', sans-serif" }}
      data-testid="signal-banner"
    >
      <div className="flex items-baseline gap-3 flex-wrap">
        <span style={{ color: "rgba(200,200,220,0.55)", fontSize: 12, letterSpacing: "0.08em" }}>GOLD SIGNAL</span>
        <span style={{ color, fontSize: 30, fontWeight: 700, lineHeight: 1 }} data-testid="signal-word">
          {word}
        </span>
        <span style={{ color: "rgba(230,232,240,0.9)", fontSize: 15 }}>
          {keyLabel(s.runStart)} → {keyLabel(s.runEnd)}
          {s.flipsAfter && s.nextSign != null && (
            <span style={{ color: s.nextSign === 1 ? UP : DOWN }}>
              {" "}
              · turns {s.nextSign === 1 ? "UP" : "DOWN"} {keyLabel(s.runEnd + 1)}
            </span>
          )}
        </span>
        <button
          onClick={onToggle}
          className="ml-auto"
          style={{
            padding: "5px 12px",
            borderRadius: 4,
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
            background: detail ? "hsl(224 70% 45%)" : "transparent",
            border: detail ? "1px solid hsl(224 70% 55%)" : "1px solid hsl(230 10% 24%)",
            color: detail ? "#fff" : "rgba(220,222,235,0.85)",
          }}
          data-testid={detail ? "button-exit-detail" : "button-details"}
        >
          {detail ? "✕ Exit detailed view" : "Detailed view"}
        </button>
      </div>
      <div style={{ color: "rgba(220,222,235,0.85)", fontSize: 13, marginTop: 6, lineHeight: 1.5 }}>
        {s.goldSince != null &&
          (followed ? (
            <>
              Gold has followed: <b style={{ color: GOLD }}>{pct(s.goldSince)}</b> since the signal turned {word.toLowerCase()}.
            </>
          ) : (
            <>
              Gold hasn't followed yet: <b style={{ color: GOLD }}>{pct(s.goldSince)}</b> since the signal turned{" "}
              {word.toLowerCase()} in {keyLabel(s.runStart)}.
            </>
          ))}{" "}
        {!s.flipsAfter && (
          <span style={{ color: "rgba(200,200,220,0.6)" }}>
            Next China data early {keyLabel(s.nextPrintKey).replace(/ \d{4}$/, "")} extends the signal to{" "}
            {keyLabel(s.lastKey + 1)}.
          </span>
        )}
      </div>
      {upRate != null && downRate != null && (
        <div style={{ color: "rgba(200,200,220,0.5)", fontSize: 11, marginTop: 4, lineHeight: 1.5 }}>
          Track record since 2021: in UP months gold was higher than 3 months earlier {s.rec.up.hit} of {s.rec.up.n}{" "}
          times ({upRate}%); in DOWN months, {s.rec.down.hit} of {s.rec.down.n} ({downRate}%).
        </div>
      )}
    </div>
  );
}

export function ChinaGoldSignalChart({
  payload,
  s,
}: {
  payload: ChinaGoldPayload;
  s: NonNullable<ReturnType<typeof useChinaGoldSignal>>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area" | "Line">[]>([]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    const chart = createChart(container, {
      width: container.clientWidth || 800,
      height: container.clientHeight || 500,
      layout: {
        background: { type: ColorType.Solid, color: "#0A0A0D" },
        textColor: "rgba(200,200,220,0.65)",
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: "hsl(230 10% 11%)" } },
      timeScale: { borderColor: "hsl(230 10% 16%)", rightOffset: 2, barSpacing: 6, minBarSpacing: 0.5 },
      rightPriceScale: { borderColor: "hsl(230 10% 16%)", scaleMargins: { top: 0.08, bottom: 0.08 } },
      leftPriceScale: { visible: false },
      crosshair: { mode: 1 },
    });
    chartRef.current = chart;
    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      const e = entries[0];
      if (!e) return;
      const w = Math.floor(e.contentRect.width);
      const h = Math.floor(e.contentRect.height);
      if (w > 0 && h > 0) {
        try {
          chart.resize(w, h);
        } catch {
          /* torn down */
        }
      }
    });
    ro.observe(container);
    return () => {
      disposed = true;
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = [];
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const x of seriesRef.current) {
      try {
        chart.removeSeries(x);
      } catch {
        /* ok */
      }
    }
    seriesRef.current = [];

    const g = payload.goldHistory;
    // Weekly times: every gold print, then weeks ahead to the end of the signal.
    const lastT = g[g.length - 1]!.time;
    const times = g.map((p) => p.time);
    const endT = keyEndTs(s.lastKey);
    for (let t = lastT + 7 * 86400; t <= endT + 6 * 86400; t += 7 * 86400) times.push(t);

    // Shading: one flat full-height area per run of same-signal weeks, each
    // run reaching to the start of the next so the blocks join. Weeks ahead
    // of the last gold print are brighter (that's the forecast).
    const cat = (t: number) => {
      const x = s.sig.get(monthKey(t));
      if (!x) return "none";
      return `${x.sign === 1 ? "up" : "down"}${t > lastT ? "-ahead" : ""}`;
    };
    const fill: Record<string, string> = {
      up: "rgba(34,197,94,0.15)",
      down: "rgba(239,68,68,0.15)",
      "up-ahead": "rgba(34,197,94,0.38)",
      "down-ahead": "rgba(239,68,68,0.38)",
    };
    let i = 0;
    while (i < times.length) {
      const c = cat(times[i]!);
      let j = i;
      while (j + 1 < times.length && cat(times[j + 1]!) === c) j++;
      if (c !== "none") {
        const pts = times.slice(i, Math.min(j + 2, times.length)).map((t) => ({ time: t as UTCTimestamp, value: 1 }));
        const area = chart.addSeries(AreaSeries, {
          priceScaleId: "shade",
          lineVisible: false,
          lineWidth: 1,
          topColor: fill[c],
          bottomColor: fill[c],
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 1 } }),
        });
        area.setData(pts);
        seriesRef.current.push(area);
      }
      i = j + 1;
    }
    chart.priceScale("shade").applyOptions({ visible: false, scaleMargins: { top: 0, bottom: 0 } });

    // Gold last, so it draws on top of the shading.
    const gold = chart.addSeries(LineSeries, {
      color: GOLD,
      lineWidth: 2,
      priceScaleId: "right",
      priceLineVisible: false,
      lastValueVisible: true,
      title: "Gold",
      priceFormat: { type: "price", precision: 0, minMove: 1 },
    });
    gold.setData(g.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    seriesRef.current.push(gold);

    chart.timeScale().setVisibleRange({
      from: keyStartTs(s.nowKey - 24) as UTCTimestamp,
      to: (times[times.length - 1]! + 7 * 86400) as UTCTimestamp,
    });
  }, [payload, s]);

  return (
    <div className="relative flex-1 min-h-0 overflow-hidden">
      <div
        className="absolute top-2 left-3 z-10 flex items-center gap-3 px-2 py-1 rounded"
        style={{
          background: "hsl(230 14% 9% / 0.8)",
          border: "1px solid hsl(230 10% 16%)",
          pointerEvents: "none",
          fontFamily: "'Inter', sans-serif",
          fontSize: 11,
          color: "rgba(220,220,235,0.85)",
        }}
      >
        <Swatch c="rgba(34,197,94,0.5)" t="China says up" />
        <Swatch c="rgba(239,68,68,0.5)" t="China says down" />
        <span style={{ color: "rgba(200,200,220,0.55)" }}>bright = ahead of today</span>
      </div>
      <div ref={containerRef} className="absolute inset-0" />
    </div>
  );
}

function Swatch({ c, t }: { c: string; t: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span style={{ width: 10, height: 10, background: c, borderRadius: 2, display: "inline-block" }} />
      {t}
    </span>
  );
}

// ─── Detailed view: the video's chart ────────────────────────────────────────
//
// Two lines, one picture: China's lending to banks and the gold price, each as
// its 3-month % change, smoothed (average of the last 3 months) so the
// month-to-month noise drops out. China is moved 3 months ahead, so where the
// lines rise and fall together the 3-month lead is working, and the part of
// the white line past today is what China says gold does next. Each line has
// its own scale (gold swings ~3x more), both centred on zero, so "above the
// middle line" means rising for both.

const CHINA_LINE = "#E5E7EB";
const SMOOTH = 3;
const FROM_YEAR = 2021;

function smooth(m: Map<number, number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const k of m.keys()) {
    let sum = 0;
    let n = 0;
    for (let j = 0; j < SMOOTH; j++) {
      const v = m.get(k - j);
      if (v == null) break;
      sum += v;
      n++;
    }
    if (n === SMOOTH) out.set(k, sum / n);
  }
  return out;
}

export function ChinaGoldLeadChart({
  payload,
  s,
}: {
  payload: ChinaGoldPayload;
  s: NonNullable<ReturnType<typeof useChinaGoldSignal>>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area" | "Line">[]>([]);

  const data = useMemo(() => {
    const lend = payload.pbocLendingHistory;
    const gold = payload.goldHistory;
    const lastGold = gold[gold.length - 1]!;
    const goldAsOf = Math.min(payload.goldDataThrough ?? lastGold.time, lastGold.time);

    // China: 3-month % change by month, smoothed, moved LAG months ahead.
    const lendByKey = new Map<number, { v: number; est: boolean }>();
    for (const p of lend) lendByKey.set(monthKey(p.time), { v: p.cnyT, est: !!p.estimated });
    const c3 = new Map<number, number>();
    for (const [k, p] of lendByKey) {
      const prev = lendByKey.get(k - WINDOW);
      if (prev && prev.v > 0) c3.set(k, (p.v / prev.v - 1) * 100);
    }
    const china = [...smooth(c3).entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([k, v]) => ({ key: k + LAG, value: v, est: lendByKey.get(k)!.est }));

    // Gold: month-end price (latest quote for the current month), 3-month % change, smoothed.
    const goldByKey = new Map<number, number>();
    for (const p of gold) goldByKey.set(monthKey(p.time), p.value);
    const g3 = new Map<number, number>();
    for (const [k, v] of goldByKey) {
      const prev = goldByKey.get(k - WINDOW);
      if (prev && prev > 0) g3.set(k, (v / prev - 1) * 100);
    }
    const goldLine = [...smooth(g3).entries()].sort((a, b) => a[0] - b[0]);

    const fromKey = FROM_YEAR * 12;
    const nowKey = monthKey(goldAsOf);
    const chinaShown = china.filter((p) => p.key >= fromKey);
    const goldShown = goldLine.filter(([k]) => k >= fromKey);
    const chinaMax = Math.max(...chinaShown.map((p) => Math.abs(p.value)), 1);
    const goldMax = Math.max(...goldShown.map(([, v]) => Math.abs(v)), 1);
    return { chinaShown, goldShown, chinaMax, goldMax, nowKey };
  }, [payload]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    const chart = createChart(container, {
      width: container.clientWidth || 800,
      height: container.clientHeight || 500,
      layout: {
        background: { type: ColorType.Solid, color: "#0A0A0D" },
        textColor: "rgba(200,200,220,0.65)",
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      },
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      timeScale: { borderColor: "hsl(230 10% 16%)", rightOffset: 1, barSpacing: 10, minBarSpacing: 2 },
      leftPriceScale: { visible: true, borderColor: "hsl(230 10% 16%)", scaleMargins: { top: 0.06, bottom: 0.06 } },
      rightPriceScale: { visible: true, borderColor: "hsl(230 10% 16%)", scaleMargins: { top: 0.06, bottom: 0.06 } },
      crosshair: { mode: 1 },
      localization: { priceFormatter: (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(0)}%` },
    });
    chartRef.current = chart;
    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      const e = entries[0];
      if (!e) return;
      const w = Math.floor(e.contentRect.width);
      const h = Math.floor(e.contentRect.height);
      if (w > 0 && h > 0) {
        try {
          chart.resize(w, h);
        } catch {
          /* torn down */
        }
      }
    });
    ro.observe(container);
    return () => {
      disposed = true;
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = [];
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const x of seriesRef.current) {
      try {
        chart.removeSeries(x);
      } catch {
        /* ok */
      }
    }
    seriesRef.current = [];
    const { chinaShown, goldShown, chinaMax, goldMax, nowKey } = data;
    const t = (k: number) => keyEndTs(k) as UTCTimestamp;
    const lastKey = Math.max(chinaShown[chinaShown.length - 1]?.key ?? nowKey, nowKey);

    // Shade the months ahead of today: that's where only China has data.
    if (lastKey > nowKey) {
      const ahead = chart.addSeries(AreaSeries, {
        priceScaleId: "shade",
        lineVisible: false,
        lineWidth: 1,
        topColor: "rgba(120,140,255,0.13)",
        bottomColor: "rgba(120,140,255,0.13)",
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 1 } }),
      });
      const pts = [];
      for (let k = nowKey; k <= lastKey; k++) pts.push({ time: t(k), value: 1 });
      ahead.setData(pts);
      seriesRef.current.push(ahead);
      chart.priceScale("shade").applyOptions({ visible: false, scaleMargins: { top: 0, bottom: 0 } });
    }

    const sym = (m: number) => () => ({ priceRange: { minValue: -m * 1.05, maxValue: m * 1.05 } });

    // China: solid for official months, dashed for the early-estimate tail.
    const firstEst = chinaShown.findIndex((p) => p.est);
    const official = firstEst < 0 ? chinaShown : chinaShown.slice(0, firstEst);
    const estTail = firstEst < 0 ? [] : chinaShown.slice(Math.max(firstEst - 1, 0));
    const chinaOpts = {
      color: CHINA_LINE,
      lineWidth: 2 as const,
      priceScaleId: "left",
      priceLineVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: sym(chinaMax),
    };
    const china = chart.addSeries(LineSeries, { ...chinaOpts, lastValueVisible: estTail.length === 0 });
    china.setData(official.map((p) => ({ time: t(p.key), value: p.value })));
    china.createPriceLine({ price: 0, color: "rgba(200,200,220,0.35)", lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: false, title: "" });
    seriesRef.current.push(china);
    if (estTail.length > 1) {
      const est = chart.addSeries(LineSeries, { ...chinaOpts, lineStyle: LineStyle.Dashed, lastValueVisible: true });
      est.setData(estTail.map((p) => ({ time: t(p.key), value: p.value })));
      seriesRef.current.push(est);
    }

    const gold = chart.addSeries(LineSeries, {
      color: GOLD,
      lineWidth: 2,
      priceScaleId: "right",
      priceLineVisible: false,
      lastValueVisible: true,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: sym(goldMax),
    });
    gold.setData(goldShown.map(([k, v]) => ({ time: t(k), value: v })));
    seriesRef.current.push(gold);

    chart.timeScale().setVisibleRange({ from: t(FROM_YEAR * 12) , to: t(lastKey) });
  }, [data]);

  const latest = data.chinaShown[data.chinaShown.length - 1];

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div
        className="flex items-center gap-x-4 gap-y-1 px-3 sm:px-5 py-2 flex-wrap flex-shrink-0"
        style={{ fontFamily: "'Inter', sans-serif", fontSize: 12, color: "rgba(220,222,235,0.85)", borderBottom: "1px solid hsl(230 10% 12%)" }}
      >
        <LegendLine c={CHINA_LINE} t="China's lending to banks, moved 3 months ahead (left scale)" />
        <LegendLine c={GOLD} t="Gold price (right scale)" />
        <span className="flex items-center gap-1.5">
          <span style={{ width: 12, height: 12, background: "rgba(120,140,255,0.3)", borderRadius: 2, display: "inline-block" }} />
          Ahead of today
        </span>
        <span style={{ color: "rgba(200,200,220,0.55)", fontSize: 11 }}>
          Both lines: 3-month % change, smoothed. Above the middle line = rising. When the white line turns, gold should turn about 3 months later.
          {latest?.est && " Dashed = early estimate from the central bank's monthly summary."}
        </span>
      </div>
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <div ref={containerRef} className="absolute inset-0" />
      </div>
    </div>
  );
}

function LegendLine({ c, t }: { c: string; t: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span style={{ width: 16, height: 3, background: c, borderRadius: 1, display: "inline-block" }} />
      {t}
    </span>
  );
}
