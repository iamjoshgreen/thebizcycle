import { logger } from "./logger.js";
import { fetchWithRetry } from "./fetchWithRetry.js";
import { yahooChartWithRetry, yahooToWeeklyMap } from "./gliFetcher.js";
import { getPbocFlows, pbocGet } from "./pbocFlows.js";

// ─── China liquidity vs gold ─────────────────────────────────────────────────
//
// PBoC lending to banks, month-end stock (2015 onward): the Monetary Authority
// balance sheet line "Claims on Other Depository Corporations" — the money the
// PBoC has put into banks through OMO, MLF, PSL, outright repos and relending.
// It is the closest free stand-in for Bloomberg's "PBoC Liquidity" series.
//
// China M2 money supply, month-end stock:
//   • 2015-01 onward: PBoC "Money Supply" table (unit: 100 million yuan).
//   • Before 2015: FRED MYAGM2CNM189N (IMF IFS, yuan). FRED's series stops in
//     2019-08, and PBoC's pre-2015 tables use an older layout, so the two are
//     spliced at 2015-01 (they agree to within rounding where they overlap).
// Both PBoC tables are one HTML page per year on pbc.gov.cn.
// USD/CNY: FRED DEXCHUS (daily) — the last reading of each month.
// Gold: Yahoo GC=F (COMEX gold futures) weekly close.
//
// Everything else on the page (growth rates, lag shift, correlation) is
// computed in the browser so the user can change it live.

const FRED_BASE = "https://api.stlouisfed.org/fred/series/observations";
const FRED_KEY = process.env.FRED_API_KEY;
const PBOC_INDEX = "/diaochatongjisi/116219/116319/index.html";
const PBOC_FIRST_YEAR = 2015;
const OBS_START = "1999-01-01";
const GOLD_START = "2000-01-01";
const DEFAULT_LAG_MONTHS = 3;

export interface ChinaGoldM2Point {
  time: number;
  cnyT: number;
  usdT: number;
  usdCny: number;
  source: "pboc" | "fred";
}

export interface ChinaGoldPbocPoint {
  time: number;
  cnyT: number;
  usdT: number;
  estimated?: boolean; // from PBoC's monthly liquidity summary, before the balance sheet is out
}

export interface ChinaGoldPoint {
  time: number;
  value: number;
}

export interface ChinaGoldPayload {
  pbocLendingHistory: ChinaGoldPbocPoint[];
  pbocDataThrough: number | null;
  latestPbocLendingCnyT: number | null;
  m2History: ChinaGoldM2Point[];
  goldHistory: ChinaGoldPoint[];
  m2DataThrough: number | null;
  goldDataThrough: number | null;
  latestM2CnyT: number | null;
  latestM2UsdT: number | null;
  latestUsdCny: number | null;
  latestGold: number | null;
  defaultLagMonths: number;
  notes: string[];
  lastUpdated: number;
}

function nextMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return m === 12 ? `${y! + 1}-01` : `${y}-${String(m! + 1).padStart(2, "0")}`;
}

// "YYYY-MM" → unix seconds at 00:00 UTC on the last day of that month
function monthEndUnix(ym: string): number {
  const [y, m] = ym.split("-").map(Number);
  return Math.floor(Date.UTC(y!, m!, 0) / 1000);
}

// ─── FRED ────────────────────────────────────────────────────────────────────

async function fetchFredRaw(series: string): Promise<Array<{ date: string; value: number }>> {
  if (!FRED_KEY) throw new Error("FRED_API_KEY not set");
  const url = `${FRED_BASE}?series_id=${series}&api_key=${FRED_KEY}&file_type=json&observation_start=${OBS_START}`;
  const resp = await fetchWithRetry(url, { label: `FRED ${series}` });
  if (!resp.ok) throw new Error(`FRED error ${resp.status} for ${series}`);
  const json = (await resp.json()) as { observations: Array<{ date: string; value: string }> };
  const out: Array<{ date: string; value: number }> = [];
  for (const o of json.observations) {
    const v = parseFloat(o.value);
    if (isFinite(v)) out.push({ date: o.date, value: v });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : 1));
  return out;
}

// ─── PBoC ────────────────────────────────────────────────────────────────────

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function tableRows(htmlText: string): string[][] {
  const rows: string[][] = [];
  for (const tr of htmlText.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = [];
    for (const td of tr[1]!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
      const c = decodeEntities(td[1]!.replace(/<[^>]+>/g, ""))
        .replace(/ /g, " ")
        .replace(/,/g, "")
        .trim();
      if (c) cells.push(c);
    }
    rows.push(cells);
  }
  return rows;
}

function firstHref(segment: string, pattern: RegExp): string | null {
  for (const m of segment.matchAll(/href=["']([^"']+)["']/g)) {
    if (pattern.test(m[1]!)) return m[1]!;
  }
  return null;
}

const MONTH_LABEL = /^20\d{2}\.(0?[1-9]|1[0-2])$/;

/**
 * One row of one yearly PBoC table: Map "YYYY-MM" → yuan.
 * `tableTitle` is the Chinese table name on the year's Money and Banking
 * Statistics page; `rowStart` matches the row label. Throws on any layout surprise.
 */
async function fetchPbocRow(
  year: number,
  yearIndexPath: string,
  tableTitle: string,
  rowStart: RegExp,
): Promise<Map<string, number>> {
  const yearPage = await pbocGet(yearIndexPath);
  const overview =
    yearPage.match(/href=["']([^"']+)["'][^>]*>\s*货币统计概览/)?.[1] ?? null;
  if (!overview) throw new Error(`PBoC ${year}: no Money and Banking Statistics link`);
  const overviewPage = await pbocGet(overview);
  const at = overviewPage.indexOf(tableTitle);
  if (at < 0) throw new Error(`PBoC ${year}: no ${tableTitle} table`);
  const tableHref = firstHref(overviewPage.slice(at, at + 1500), /\.html?$/i);
  if (!tableHref) throw new Error(`PBoC ${year}: no ${tableTitle} htm link`);
  const tableText = await pbocGet(tableHref);
  if (!tableText.includes("亿元")) throw new Error(`PBoC ${year}: ${tableTitle} unit is not 100 million yuan`);

  const rows = tableRows(tableText);
  const header = rows.find((r) => r.some((c) => MONTH_LABEL.test(c)));
  const row = rows.find((r) => r.length > 1 && rowStart.test(r[0]!.replace(/\s+/g, "")));
  if (!header || !row) throw new Error(`PBoC ${year}: could not find header or row in ${tableTitle}`);
  const months = header.filter((c) => MONTH_LABEL.test(c));
  const values = row.slice(1).filter((c) => /^-?\d+(\.\d+)?$/.test(c)).map(Number);

  const out = new Map<string, number>();
  values.forEach((v, i) => {
    const label = months[i];
    if (!label) return;
    const [y, m] = label.split(".");
    if (Number(y) !== year) throw new Error(`PBoC ${year}: column ${label} is not in this year`);
    out.set(`${y}-${m!.padStart(2, "0")}`, v * 1e8);
  });
  if (out.size === 0) throw new Error(`PBoC ${year}: no values in ${tableTitle}`);
  return out;
}

interface PbocSeries {
  m2: Map<string, number>;
  lending: Map<string, number>;
}

async function fetchPboc(): Promise<PbocSeries> {
  const index = await pbocGet(PBOC_INDEX);
  const years = new Map<number, string>();
  for (const m of index.matchAll(/href=["'](\/diaochatongjisi\/116219\/116319\/[^"']+\/index\.html)["'][^>]*>(\d{4})年统计数据/g)) {
    years.set(Number(m[2]), m[1]!);
  }
  const wanted = [...years.keys()].filter((y) => y >= PBOC_FIRST_YEAR).sort((a, b) => a - b);
  if (wanted.length === 0) throw new Error("PBoC: no yearly statistics links found");
  const thisYear = new Date().getUTCFullYear();
  if (!wanted.includes(thisYear) && !wanted.includes(thisYear - 1)) {
    throw new Error("PBoC: index has no recent year");
  }

  const m2 = new Map<string, number>();
  const lending = new Map<string, number>();
  // A few years at a time — PBoC is slow from overseas and we don't want to hammer it.
  for (let i = 0; i < wanted.length; i += 3) {
    const batch = wanted.slice(i, i + 3);
    const results = await Promise.all(
      batch.map(async (y) => {
        const path = years.get(y)!;
        const m2Year = await fetchPbocRow(y, path, "货币供应量", /M2/);
        // Monetary Authority balance sheet → Claims on Other Depository
        // Corporations: the PBoC's lending to banks (OMO, MLF, PSL, relending…).
        const lendYear = await fetchPbocRow(y, path, "货币当局资产负债表", /^对其他存款性公司债权/);
        return { m2Year, lendYear };
      }),
    );
    for (const { m2Year, lendYear } of results) {
      for (const [k, v] of m2Year) m2.set(k, v);
      for (const [k, v] of lendYear) lending.set(k, v);
    }
  }
  return { m2, lending };
}

// ─── Main ────────────────────────────────────────────────────────────────────

export async function fetchChinaGoldPayload(): Promise<ChinaGoldPayload> {
  const notes: string[] = [];

  const [fredM2, fx, pboc] = await Promise.all([
    fetchFredRaw("MYAGM2CNM189N"),
    fetchFredRaw("DEXCHUS"),
    fetchPboc(),
  ]);

  // Month-end USD/CNY: last daily reading in each month.
  const fxByMonth = new Map<string, number>();
  for (const o of fx) fxByMonth.set(o.date.slice(0, 7), o.value);

  const cnyByMonth = new Map<string, { v: number; source: "pboc" | "fred" }>();
  for (const o of fredM2) {
    const ym = o.date.slice(0, 7);
    if (Number(ym.slice(0, 4)) < PBOC_FIRST_YEAR) cnyByMonth.set(ym, { v: o.value, source: "fred" });
  }
  for (const [ym, v] of pboc.m2) cnyByMonth.set(ym, { v, source: "pboc" });

  const m2History: ChinaGoldM2Point[] = [];
  let missingFx = 0;
  for (const ym of [...cnyByMonth.keys()].sort()) {
    const usdCny = fxByMonth.get(ym);
    if (usdCny == null) {
      missingFx++;
      continue;
    }
    const { v, source } = cnyByMonth.get(ym)!;
    m2History.push({
      time: monthEndUnix(ym),
      cnyT: v / 1e12,
      usdT: v / usdCny / 1e12,
      usdCny,
      source,
    });
  }
  if (missingFx > 0) notes.push(`${missingFx} month(s) skipped: no USD/CNY reading yet.`);
  const pbocLendingHistory: ChinaGoldPbocPoint[] = [];
  for (const ym of [...pboc.lending.keys()].sort()) {
    const usdCny = fxByMonth.get(ym);
    if (usdCny == null) continue;
    const v = pboc.lending.get(ym)!;
    pbocLendingHistory.push({ time: monthEndUnix(ym), cnyT: v / 1e12, usdT: v / usdCny / 1e12 });
  }
  if (pbocLendingHistory.length < 100) {
    throw new Error(`Too little PBoC lending history (${pbocLendingHistory.length} months)`);
  }

  // Months after the last balance-sheet month: last official level plus the
  // net bank lending from PBoC's monthly liquidity summary (out ~2 days after
  // month end). Replaced by the official figure once the balance sheet lands.
  const lastOfficialYm = [...pboc.lending.keys()].sort().pop()!;
  const flows = await getPbocFlows(lastOfficialYm);
  if (flows.error) notes.push(`Early China estimate unavailable this refresh: ${flows.error}`);
  let level = pboc.lending.get(lastOfficialYm)!;
  let nextYm = nextMonth(lastOfficialYm);
  const lastFx = [...fxByMonth.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).pop()?.[1] ?? null;
  while (flows.store[nextYm] && lastFx != null) {
    level += flows.store[nextYm]!.bankLendingNetYuan;
    const usdCny = fxByMonth.get(nextYm) ?? lastFx;
    pbocLendingHistory.push({ time: monthEndUnix(nextYm), cnyT: level / 1e12, usdT: level / usdCny / 1e12, estimated: true });
    nextYm = nextMonth(nextYm);
  }
  if (m2History.length < 120) throw new Error(`Too little China M2 history (${m2History.length} months)`);

  // Gold
  const period2 = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
  const goldRes = await yahooChartWithRetry("GC=F", { period1: GOLD_START, period2, interval: "1wk" });
  if (!goldRes) throw new Error("Yahoo GC=F (gold) unavailable");
  const goldHistory = [...yahooToWeeklyMap(goldRes).entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time, value }));
  if (goldHistory.length < 500) throw new Error(`Too little gold history (${goldHistory.length} weeks)`);

  const lastM2 = m2History[m2History.length - 1]!;
  const lastGold = goldHistory[goldHistory.length - 1]!;
  notes.push(
    "PBoC lending to banks: PBoC balance sheet, claims on other depository corporations (2015 onward). China M2: PBoC (2015 onward), FRED MYAGM2CNM189N before 2015. USD/CNY: FRED DEXCHUS. Gold: COMEX futures GC=F via Yahoo.",
  );
  notes.push("PBoC posts a monthly liquidity summary ~2 days after month end (used for the latest month, marked estimated) and the balance sheet ~10th–15th.");
  // Weekly bars are stamped with their Friday, so the current (unfinished)
  // week would read as a future date. Its close is the latest quote, as of now.
  const todayUtc = Math.floor(Date.now() / 86400_000) * 86400;
  const goldAsOf = Math.min(lastGold.time, todayUtc);

  logger.info(
    { m2Months: m2History.length, lendingMonths: pbocLendingHistory.length, m2Through: lastM2.time, goldWeeks: goldHistory.length },
    "china-gold payload built",
  );

  const lastLend = pbocLendingHistory[pbocLendingHistory.length - 1]!;
  return {
    pbocLendingHistory,
    pbocDataThrough: lastLend.time,
    latestPbocLendingCnyT: lastLend.cnyT,
    m2History,
    goldHistory,
    m2DataThrough: lastM2.time,
    goldDataThrough: goldAsOf,
    latestM2CnyT: lastM2.cnyT,
    latestM2UsdT: lastM2.usdT,
    latestUsdCny: lastM2.usdCny,
    latestGold: lastGold.value,
    defaultLagMonths: DEFAULT_LAG_MONTHS,
    notes,
    lastUpdated: Math.floor(Date.now() / 1000),
  };
}
