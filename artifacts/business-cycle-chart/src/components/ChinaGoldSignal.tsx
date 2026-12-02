import { useEffect, useMemo, useRef } from "react";
import type { ChinaGoldPayload } from "@workspace/api-client-react";
import {
  ColorType,
  createChart,
  AreaSeries,
  LineSeries,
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
  onDetails,
}: {
  s: NonNullable<ReturnType<typeof useChinaGoldSignal>>;
  onDetails: () => void;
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
          onClick={onDetails}
          className="ml-auto"
          style={{
            padding: "3px 10px",
            borderRadius: 4,
            fontSize: 11,
            cursor: "pointer",
            background: "transparent",
            border: "1px solid hsl(230 10% 20%)",
            color: "rgba(200,200,220,0.6)",
          }}
          data-testid="button-details"
        >
          Details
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
            Next China data ~{keyLabel(s.nextPrintKey).replace(/ \d{4}$/, "")} 10–15 extends the signal to{" "}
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
