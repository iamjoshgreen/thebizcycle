import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  useGetChinaGold,
  useRefreshChinaGold,
  getGetChinaGoldQueryKey,
} from "@workspace/api-client-react";
import type { ChinaGoldPayload } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ColorType,
  createChart,
  LineSeries,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import TopBar from "@/components/TopBar";
import { useToast } from "@/hooks/use-toast";
import { usePersistedSettings, useSaveStatus } from "@/hooks/use-persisted-settings";
import { ChinaGoldSignalBanner, ChinaGoldSignalChart, useChinaGoldSignal } from "@/components/ChinaGoldSignal";

// ─── Settings ────────────────────────────────────────────────────────────────

type Currency = "usd" | "cny";
type View = "growth" | "level";
type ChinaSeries = "pboc" | "m2";

interface ChinaGoldSettings {
  mode: "simple" | "detail";
  series: ChinaSeries;
  currency: Currency;
  view: View;
  chinaWindow: number; // months
  goldWindow: number; // months
  leadMonths: number;
  fromGrowth: string; // start date for the % change view
  fromLevel: string; // start date for the level view
}

// Defaults follow the video: PBoC liquidity in yuan, 3-month % change on both
// lines, China shifted 3 months, the % change view from 2021 and the level
// view from 2005 (his "Gold to China's M2 since 2000s" correlation).
const DEFAULTS: ChinaGoldSettings = {
  mode: "simple",
  series: "pboc",
  currency: "cny",
  view: "growth",
  chinaWindow: 3,
  goldWindow: 3,
  leadMonths: 3,
  fromGrowth: "2021-01-01",
  fromLevel: "2005-01-01",
};

const CHINA_WINDOWS = [1, 3, 6, 12];
const GOLD_WINDOWS = [1, 3, 6, 12];
const SERIES_LABEL: Record<ChinaSeries, string> = {
  pboc: "PBoC lending to banks",
  m2: "China M2",
};
const MAX_LEAD = 12;

const CHINA_COLOR = "#EF4444";
const GOLD_COLOR = "#FBBF24";

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface Pt {
  time: number;
  value: number;
}

function isoToUnix(iso: string): number {
  return Math.floor(new Date(iso + "T00:00:00Z").getTime() / 1000);
}

function fmtMonth(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

function fmtDay(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

// Month-end timestamp `n` months after the month-end timestamp `ts`.
function addMonthsMonthEnd(ts: number, n: number): number {
  const d = new Date(ts * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1 + n, 0) / 1000);
}

// Same calendar day `n` months earlier (clamped to month end).
function subMonths(ts: number, n: number): number {
  const d = new Date(ts * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - n;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay)) / 1000);
}

// Last point with time ≤ ts (series sorted ascending), or null.
function valueAtOrBefore(series: Pt[], ts: number): number | null {
  let lo = 0;
  let hi = series.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]!.time <= ts) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 ? series[ans]!.value : null;
}

// % change of a monthly series over `n` months (index-based: one point per month).
function monthlyGrowth(series: Pt[], n: number): Pt[] {
  const out: Pt[] = [];
  for (let i = n; i < series.length; i++) {
    const prev = series[i - n]!.value;
    if (prev > 0) out.push({ time: series[i]!.time, value: (series[i]!.value / prev - 1) * 100 });
  }
  return out;
}

// % change of a weekly series vs the value `n` calendar months earlier.
function weeklyGrowth(series: Pt[], n: number): Pt[] {
  const out: Pt[] = [];
  const first = series[0]?.time ?? 0;
  for (const p of series) {
    const backTs = subMonths(p.time, n);
    if (backTs < first) continue;
    const prev = valueAtOrBefore(series, backTs);
    if (prev && prev > 0) out.push({ time: p.time, value: (p.value / prev - 1) * 100 });
  }
  return out;
}

function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 12) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

// Correlation between China (monthly, shifted forward `lead` months) and gold
// (weekly, sampled at each shifted month end), over pairs on/after fromTs.
function leadCorrelation(
  china: Pt[],
  gold: Pt[],
  lead: number,
  fromTs: number,
): { r: number | null; n: number; firstTs: number | null } {
  let firstTs: number | null = null;
  const lastGold = gold[gold.length - 1]?.time ?? 0;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const p of china) {
    const t = addMonthsMonthEnd(p.time, lead);
    if (t < fromTs || t > lastGold) continue;
    const g = valueAtOrBefore(gold, t);
    if (g == null) continue;
    if (firstTs == null) firstTs = t;
    xs.push(p.value);
    ys.push(g);
  }
  return { r: pearson(xs, ys), n: xs.length, firstTs };
}

const fmtPct = (v: number | null | undefined, digits = 1) =>
  v == null || !isFinite(v) ? "–" : `${v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;

// ─── Page ────────────────────────────────────────────────────────────────────

export default function ChinaGoldPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data, isLoading, isError } = useGetChinaGold();
  const refreshMutation = useRefreshChinaGold();
  const payload = data as ChinaGoldPayload | undefined;

  const { value: s, setValue: setS, isSaving, saveError } = usePersistedSettings<ChinaGoldSettings>(
    "china_gold_page_v2",
    DEFAULTS,
  );
  const saveStatus = useSaveStatus(isSaving, saveError);
  const set = useCallback(
    <K extends keyof ChinaGoldSettings>(k: K, v: ChinaGoldSettings[K]) => setS((p) => ({ ...p, [k]: v })),
    [setS],
  );

  const handleRefresh = useCallback(() => {
    refreshMutation.mutate(undefined, {
      onSuccess: (fresh) => {
        queryClient.setQueryData(getGetChinaGoldQueryKey(), fresh);
        queryClient.invalidateQueries({ queryKey: getGetChinaGoldQueryKey() });
      },
      onError: (err) =>
        toast({
          title: "Refresh failed",
          description: err instanceof Error ? err.message : "Could not reach the data sources",
          variant: "destructive",
        }),
    });
  }, [refreshMutation, queryClient, toast]);

  // ─── Derived series ────────────────────────────────────────────────────────

  const chinaRaw: Pt[] = useMemo(
    () =>
      ((s.series === "pboc" ? payload?.pbocLendingHistory : payload?.m2History) ?? []).map((p) => ({
        time: p.time,
        value: s.currency === "usd" ? p.usdT : p.cnyT,
      })),
    [payload, s.currency, s.series],
  );
  const goldRaw: Pt[] = useMemo(() => payload?.goldHistory ?? [], [payload]);
  const signal = useChinaGoldSignal(payload);
  const detail = s.mode === "detail";

  const chinaSeries = useMemo(
    () => (s.view === "growth" ? monthlyGrowth(chinaRaw, s.chinaWindow) : chinaRaw),
    [chinaRaw, s.view, s.chinaWindow],
  );
  const goldSeries = useMemo(
    () => (s.view === "growth" ? weeklyGrowth(goldRaw, s.goldWindow) : goldRaw),
    [goldRaw, s.view, s.goldWindow],
  );

  const fromDate = s.view === "growth" ? s.fromGrowth : s.fromLevel;
  const fromTs = isoToUnix(fromDate);
  const useLog = s.view === "level"; // chart display only; correlation uses raw values
  const seriesName = SERIES_LABEL[s.series];

  const stats = useMemo(() => {
    if (chinaSeries.length === 0 || goldSeries.length === 0) return null;
    const current = leadCorrelation(chinaSeries, goldSeries, s.leadMonths, fromTs);
    let best: { lead: number; r: number } | null = null;
    for (let L = 0; L <= MAX_LEAD; L++) {
      const { r } = leadCorrelation(chinaSeries, goldSeries, L, fromTs);
      if (r != null && (best == null || r > best.r)) best = { lead: L, r };
    }
    const chinaYoy = monthlyGrowth(chinaRaw, 12);
    const goldYoy = weeklyGrowth(goldRaw, 12);
    return {
      current,
      best,
      chinaLatest: chinaSeries[chinaSeries.length - 1]!,
      goldLatest: goldSeries[goldSeries.length - 1]!,
      chinaYoyLatest: chinaYoy[chinaYoy.length - 1]?.value ?? null,
      goldYoyLatest: goldYoy[goldYoy.length - 1]?.value ?? null,
    };
  }, [chinaSeries, goldSeries, chinaRaw, goldRaw, s.leadMonths, fromTs]);

  // ─── Chart ─────────────────────────────────────────────────────────────────

  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const goldRef = useRef<ISeriesApi<"Line"> | null>(null);
  const chinaRef = useRef<ISeriesApi<"Line"> | null>(null);
  const chinaAheadRef = useRef<ISeriesApi<"Line"> | null>(null);
  const zeroLinesRef = useRef<Array<{ series: ISeriesApi<"Line">; line: IPriceLine }>>([]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;
    const chart = createChart(container, {
      width: container.clientWidth || 800,
      height: container.clientHeight || 500,
      autoSize: false,
      layout: {
        background: { type: ColorType.Solid, color: "#0A0A0D" },
        textColor: "rgba(200,200,220,0.65)",
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "hsl(230 10% 11%)" },
        horzLines: { color: "hsl(230 10% 11%)" },
      },
      timeScale: {
        borderColor: "hsl(230 10% 16%)",
        rightOffset: 6,
        barSpacing: 3,
        minBarSpacing: 0.3,
      },
      rightPriceScale: { borderColor: "hsl(230 10% 16%)", scaleMargins: { top: 0.08, bottom: 0.08 } },
      leftPriceScale: { visible: true, borderColor: "hsl(230 10% 16%)", scaleMargins: { top: 0.08, bottom: 0.08 } },
      crosshair: { mode: 1 },
    });
    chartRef.current = chart;

    goldRef.current = chart.addSeries(LineSeries, {
      color: GOLD_COLOR,
      lineWidth: 2,
      priceScaleId: "right",
      priceLineVisible: false,
      lastValueVisible: true,
      title: "Gold",
    });
    chinaRef.current = chart.addSeries(LineSeries, {
      color: CHINA_COLOR,
      lineWidth: 2,
      priceScaleId: "left",
      priceLineVisible: false,
      lastValueVisible: false,
      title: "",
    });
    chinaAheadRef.current = chart.addSeries(LineSeries, {
      color: CHINA_COLOR,
      lineWidth: 2,
      lineStyle: 2,
      priceScaleId: "left",
      priceLineVisible: false,
      lastValueVisible: true,
      title: "China M2",
    });

    const ro = new ResizeObserver((entries) => {
      if (disposed) return;
      const e = entries[0];
      if (!e) return;
      const w = Math.floor(e.contentRect.width);
      const h = Math.floor(e.contentRect.height);
      if (w <= 0 || h <= 0) return;
      try {
        chart.resize(w, h);
      } catch {
        /* torn down */
      }
    });
    ro.observe(container);

    return () => {
      disposed = true;
      try {
        ro.disconnect();
      } catch {
        /* ok */
      }
      try {
        chart.remove();
      } catch {
        /* ok */
      }
      chartRef.current = null;
      goldRef.current = null;
      chinaRef.current = null;
      chinaAheadRef.current = null;
      zeroLinesRef.current = [];
    };
  }, [detail]);

  useEffect(() => {
    const chart = chartRef.current;
    const gold = goldRef.current;
    const china = chinaRef.current;
    const ahead = chinaAheadRef.current;
    if (!chart || !gold || !china || !ahead) return;
    if (chinaSeries.length === 0 || goldSeries.length === 0) return;

    const mode = useLog ? 1 : 0; // 1 = logarithmic
    chart.applyOptions({
      rightPriceScale: { mode },
      leftPriceScale: { mode },
    });
    const pctFormat = { type: "custom" as const, formatter: (v: number) => `${v.toFixed(1)}%`, minMove: 0.1 };
    const levelGold = { type: "price" as const, precision: 0, minMove: 1 };
    const levelChina = {
      type: "custom" as const,
      formatter: (v: number) => `${s.currency === "usd" ? "$" : "¥"}${v.toFixed(1)}T`,
      minMove: 0.1,
    };
    gold.applyOptions({ priceFormat: useLog ? levelGold : pctFormat });
    china.applyOptions({ priceFormat: useLog ? levelChina : pctFormat });
    ahead.applyOptions({ priceFormat: useLog ? levelChina : pctFormat });

    const goldData = goldSeries
      .filter((p) => p.time >= fromTs)
      .map((p) => ({ time: p.time as UTCTimestamp, value: p.value }));
    gold.setData(goldData);

    const lastGold = goldSeries[goldSeries.length - 1]!.time;
    const shifted = chinaSeries
      .map((p) => ({ time: addMonthsMonthEnd(p.time, s.leadMonths), value: p.value }))
      .filter((p) => p.time >= fromTs);
    const past = shifted.filter((p) => p.time <= lastGold);
    // The dashed part is the shifted China line beyond the latest gold print —
    // where the overlay says gold "should" be heading. It starts at the last
    // solid point so the two segments join.
    const future = shifted.filter((p) => p.time > lastGold);
    const aheadPts = future.length > 0 && past.length > 0 ? [past[past.length - 1]!, ...future] : future;
    // Only one China value label on the axis: the dashed line's end when it
    // exists (shift > 0), otherwise the solid line's.
    const axisTitle = s.series === "pboc" ? "PBoC" : "China M2";
    china.applyOptions({ lastValueVisible: aheadPts.length === 0, title: aheadPts.length === 0 ? axisTitle : "" });
    ahead.applyOptions({ title: axisTitle });
    china.setData(past.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
    ahead.setData(aheadPts.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));

    for (const { series, line } of zeroLinesRef.current) {
      try {
        series.removePriceLine(line);
      } catch {
        /* ok */
      }
    }
    zeroLinesRef.current = [];
    if (!useLog) {
      const zero = { price: 0, lineWidth: 1 as const, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" };
      zeroLinesRef.current.push({ series: gold, line: gold.createPriceLine({ ...zero, color: "rgba(251,191,36,0.35)" }) });
      zeroLinesRef.current.push({ series: china, line: china.createPriceLine({ ...zero, color: "rgba(239,68,68,0.35)" }) });
    }

    const rightEdge = Math.max(lastGold, shifted[shifted.length - 1]?.time ?? lastGold) + 20 * 86400;
    chart.timeScale().setVisibleRange({ from: fromTs as UTCTimestamp, to: rightEdge as UTCTimestamp });
  }, [chinaSeries, goldSeries, s.leadMonths, s.currency, s.series, fromTs, useLog, detail]);

  // ─── UI ────────────────────────────────────────────────────────────────────

  const label = {
    color: "rgba(200,200,220,0.55)",
    fontSize: "11px",
    fontFamily: "'Inter', sans-serif",
  } as const;
  const inputStyle = {
    background: "hsl(230 12% 12%)",
    color: "rgba(200,200,220,0.85)",
    border: "1px solid hsl(230 10% 18%)",
    borderRadius: "4px",
    padding: "3px 6px",
    fontFamily: "'JetBrains Mono', monospace",
    fontSize: "11px",
    colorScheme: "dark" as const,
  };
  const divider = <div className="hidden sm:block" style={{ width: "1px", height: "18px", background: "hsl(230 10% 16%)" }} />;

  const seg = <T extends string | number>(
    options: Array<{ v: T; t: string }>,
    value: T,
    onPick: (v: T) => void,
    testId: string,
  ) => (
    <div className="flex" style={{ border: "1px solid hsl(230 10% 18%)", borderRadius: 4, overflow: "hidden" }}>
      {options.map((o) => {
        const on = o.v === value;
        return (
          <button
            key={String(o.v)}
            onClick={() => onPick(o.v)}
            data-testid={`${testId}-${o.v}`}
            style={{
              padding: "3px 8px",
              fontSize: "11px",
              fontFamily: "'JetBrains Mono', monospace",
              cursor: "pointer",
              background: on ? "hsl(224 60% 30% / 0.55)" : "transparent",
              color: on ? "rgba(230,235,255,0.95)" : "rgba(200,200,220,0.55)",
              border: "none",
            }}
          >
            {o.t}
          </button>
        );
      })}
    </div>
  );

  const corrColor = (r: number | null | undefined) =>
    r == null ? "rgba(200,200,220,0.5)" : r >= 0.5 ? "#4ade80" : r >= 0.2 ? "#FBBF24" : "#f87171";

  const chinaUnit = s.currency === "usd" ? "USD" : "yuan";
  const chinaDesc =
    s.view === "growth"
      ? `${seriesName} (${chinaUnit}) ${s.chinaWindow}-mo % change`
      : `${seriesName} in ${chinaUnit}`;
  const goldDesc = s.view === "growth" ? `Gold ${s.goldWindow}-mo % change` : "Gold (COMEX futures)";
  const noData = !isLoading && !payload;

  return (
    <div className="flex flex-col w-full h-full overflow-hidden" style={{ background: "#0A0A0D" }}>
      <TopBar
        lastUpdated={payload?.lastUpdated ?? null}
        isRefreshing={refreshMutation.isPending}
        onRefresh={handleRefresh}
        saveStatus={saveStatus}
      />

      {!detail && payload && signal && (
        <ChinaGoldSignalBanner s={signal} onDetails={() => set("mode", "detail")} />
      )}

      {/* Controls */}
      {detail && (
      <div
        className="flex items-center gap-2 sm:gap-3 px-2 sm:px-4 py-2 flex-shrink-0 flex-wrap"
        style={{ borderBottom: "1px solid hsl(230 10% 12%)" }}
      >
        <button
          onClick={() => set("mode", "simple")}
          style={{
            padding: "3px 8px",
            borderRadius: "4px",
            fontSize: "11px",
            fontFamily: "'Inter', sans-serif",
            cursor: "pointer",
            background: "hsl(224 60% 30% / 0.55)",
            border: "1px solid hsl(230 10% 18%)",
            color: "rgba(230,235,255,0.95)",
          }}
          data-testid="button-simple"
        >
          ← Signal
        </button>
        {divider}
        <span style={label}>View</span>
        {seg(
          [
            { v: "growth" as View, t: "% change" },
            { v: "level" as View, t: "Level" },
          ],
          s.view,
          (v) => set("view", v),
          "seg-view",
        )}
        {divider}
        <span style={label}>China line</span>
        {seg(
          [
            { v: "pboc" as ChinaSeries, t: "PBoC lending" },
            { v: "m2" as ChinaSeries, t: "M2" },
          ],
          s.series,
          (v) => set("series", v),
          "seg-series",
        )}
        {divider}
        <span style={label}>In</span>
        {seg(
          [
            { v: "usd" as Currency, t: "USD" },
            { v: "cny" as Currency, t: "Yuan" },
          ],
          s.currency,
          (v) => set("currency", v),
          "seg-currency",
        )}
        {s.view === "growth" && (
          <>
            {divider}
            <span style={label}>China window</span>
            {seg(
              CHINA_WINDOWS.map((n) => ({ v: n, t: `${n}m` })),
              s.chinaWindow,
              (v) => set("chinaWindow", v),
              "seg-china-window",
            )}
            <span style={label}>Gold window</span>
            {seg(
              GOLD_WINDOWS.map((n) => ({ v: n, t: `${n}m` })),
              s.goldWindow,
              (v) => set("goldWindow", v),
              "seg-gold-window",
            )}
          </>
        )}
        {divider}
        <label className="flex items-center gap-2" style={label} title="Shift the China line forward in time. The video's thesis: gold follows China's money supply by about 3 months.">
          Shift China forward
          <input
            type="range"
            min={0}
            max={MAX_LEAD}
            step={1}
            value={s.leadMonths}
            onChange={(e) => set("leadMonths", Number(e.target.value))}
            style={{ width: 110, accentColor: CHINA_COLOR }}
            data-testid="input-lead"
          />
          <span style={{ ...inputStyle, padding: "2px 6px", minWidth: 34, textAlign: "center" }}>{s.leadMonths}m</span>
        </label>
        {divider}
        <label className="flex items-center gap-2" style={label}>
          From
          <input
            type="date"
            value={fromDate}
            min="2000-01-01"
            max="2025-12-31"
            onChange={(e) => e.target.value && set(s.view === "growth" ? "fromGrowth" : "fromLevel", e.target.value)}
            style={inputStyle}
            data-testid="input-from"
          />
        </label>
        <button
          onClick={() => setS({ ...DEFAULTS, mode: "detail" })}
          title="Reset to defaults: PBoC lending to banks in yuan, 3-month % change, 3-month shift, from 2021 (level view from 2005)"
          style={{
            padding: "3px 8px",
            borderRadius: "4px",
            fontSize: "11px",
            fontFamily: "'Inter', sans-serif",
            cursor: "pointer",
            background: "transparent",
            border: "1px solid hsl(230 10% 18%)",
            color: "rgba(200,200,220,0.5)",
          }}
          data-testid="button-reset"
        >
          Reset
        </button>
      </div>
      )}

      {/* Stats strip */}
      {detail && payload && stats && (
        <div
          className="flex items-stretch gap-x-5 gap-y-1 px-2 sm:px-4 py-2 flex-shrink-0 flex-wrap"
          style={{ borderBottom: "1px solid hsl(230 10% 12%)", fontFamily: "'JetBrains Mono', monospace" }}
          data-testid="stats-strip"
        >
          <Stat
            k={`CORRELATION @ ${s.leadMonths}M SHIFT`}
            v={stats.current.r == null ? "–" : stats.current.r.toFixed(2)}
            color={corrColor(stats.current.r)}
            sub={`${stats.current.n} months since ${
              stats.current.firstTs != null ? new Date(stats.current.firstTs * 1000).getUTCFullYear() : fromDate.slice(0, 4)
            }`}
          />
          <Stat
            k="BEST SHIFT 0–12M"
            v={stats.best ? `${stats.best.lead}m` : "–"}
            color="rgba(220,225,240,0.9)"
            sub={stats.best ? `r = ${stats.best.r.toFixed(2)}` : ""}
            onClick={stats.best ? () => set("leadMonths", stats.best!.lead) : undefined}
          />
          <Stat
            k={`${seriesName.toUpperCase()} · ${fmtMonth(
              (s.series === "pboc" ? payload.pbocDataThrough : payload.m2DataThrough) ?? 0,
            ).toUpperCase()}`}
            v={`${s.currency === "usd" ? "$" : "¥"}${(chinaRaw[chinaRaw.length - 1]?.value ?? 0).toFixed(1)}T`}
            color={CHINA_COLOR}
            sub={`${fmtPct(stats.chinaYoyLatest)} YoY · USD/CNY ${payload.latestUsdCny?.toFixed(3) ?? "–"}`}
          />
          <Stat
            k={`GOLD · ${fmtDay(payload.goldDataThrough ?? 0).toUpperCase()}`}
            v={`$${Math.round(payload.latestGold ?? 0).toLocaleString("en-US")}`}
            color={GOLD_COLOR}
            sub={`${fmtPct(stats.goldYoyLatest)} YoY`}
          />
        </div>
      )}

      {!detail && payload && signal ? (
        <ChinaGoldSignalChart payload={payload} s={signal} />
      ) : (
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {isLoading && !payload && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3">
            <div
              className="w-5 h-5 rounded-full border-2 border-transparent animate-spin"
              style={{ borderTopColor: "hsl(224 100% 58%)", borderRightColor: "hsl(224 100% 58% / 0.3)" }}
            />
            <span style={{ color: "hsl(220 10% 40%)", fontFamily: "'JetBrains Mono', monospace", fontSize: "12px" }}>
              Loading from database…
            </span>
          </div>
        )}
        {noData && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 text-center px-4">
            <span style={{ color: "rgba(220,225,235,0.85)", fontFamily: "'Inter', sans-serif", fontSize: 14 }}>
              {isError ? "No China liquidity data in the database yet." : "No China liquidity data."}
            </span>
            <span style={{ color: "rgba(200,200,220,0.5)", fontFamily: "'JetBrains Mono', monospace", fontSize: 11 }}>
              Click Refresh to load from the PBoC, FRED and Yahoo.
            </span>
          </div>
        )}

        {/* Legend */}
        {detail && payload && (
          <div
            className="absolute top-3 left-14 z-10 hidden sm:flex flex-col gap-1.5 px-3 py-2 rounded"
            style={{
              background: "hsl(230 14% 9% / 0.78)",
              backdropFilter: "blur(8px)",
              border: "1px solid hsl(230 10% 16%)",
              pointerEvents: "none",
              minWidth: "250px",
            }}
          >
            <div style={{ color: "rgba(200,200,220,0.4)", fontSize: "9px", fontFamily: "'JetBrains Mono', monospace", letterSpacing: "0.08em" }}>
              CHINA LIQUIDITY → GOLD
            </div>
            <LegendRow color={GOLD_COLOR} text={`${goldDesc} · right axis`} />
            <LegendRow color={CHINA_COLOR} text={`${chinaDesc}, shifted +${s.leadMonths}m · left axis`} />
            <LegendRow color={CHINA_COLOR} dashed text="Shifted China past the latest gold print" />
          </div>
        )}

        {detail && <div ref={containerRef} className="absolute inset-0" />}
      </div>
      )}

      {!detail && payload && (
        <div
          className="px-2 sm:px-4 py-1.5 flex-shrink-0"
          style={{
            borderTop: "1px solid hsl(230 10% 12%)",
            color: "rgba(200,200,220,0.38)",
            fontSize: "10px",
            fontFamily: "'JetBrains Mono', monospace",
            lineHeight: 1.5,
          }}
        >
          Signal: China's central bank lending to banks, 3-month % change, moved 3 months forward (the video's rule).
          Above zero = UP. Data: PBoC balance sheet, gold COMEX GC=F.
        </div>
      )}

      {detail && payload && (
        <div
          className="px-2 sm:px-4 py-1.5 flex-shrink-0"
          style={{
            borderTop: "1px solid hsl(230 10% 12%)",
            color: "rgba(200,200,220,0.38)",
            fontSize: "10px",
            fontFamily: "'JetBrains Mono', monospace",
            lineHeight: 1.5,
          }}
        >
          Sources: PBoC lending to banks — PBoC balance sheet, claims on other depository corporations (2015 on), the
          closest free stand-in for Bloomberg's "PBoC Liquidity"; China M2 — PBoC (2015 on), FRED MYAGM2CNM189N (before
          2015); USD/CNY — FRED DEXCHUS; gold — COMEX GC=F. New PBoC prints land ~10th–15th of the next month.
          Correlation is Pearson on month-end pairs.
        </div>
      )}
    </div>
  );
}

function Stat({
  k,
  v,
  sub,
  color,
  onClick,
}: {
  k: string;
  v: string;
  sub: string;
  color: string;
  onClick?: () => void;
}) {
  return (
    <div
      className="flex flex-col"
      onClick={onClick}
      title={onClick ? "Click to use this shift" : undefined}
      style={{ cursor: onClick ? "pointer" : "default", minWidth: 120 }}
    >
      <span style={{ color: "rgba(200,200,220,0.4)", fontSize: "9px", letterSpacing: "0.08em" }}>{k}</span>
      <span style={{ color, fontSize: "15px", fontWeight: 500, lineHeight: 1.3 }}>{v}</span>
      <span style={{ color: "rgba(200,200,220,0.5)", fontSize: "10px" }}>{sub}</span>
    </div>
  );
}

function LegendRow({ color, text, dashed }: { color: string; text: string; dashed?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <div
        className="w-4"
        style={{
          height: "2px",
          background: dashed ? `repeating-linear-gradient(to right, ${color} 0 4px, transparent 4px 7px)` : color,
        }}
      />
      <span style={{ color: "rgba(220,220,235,0.85)", fontFamily: "'Inter', sans-serif", fontSize: "11px" }}>{text}</span>
    </div>
  );
}
