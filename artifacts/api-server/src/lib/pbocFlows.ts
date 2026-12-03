import { logger } from "./logger.js";
import { readIndicator, writeIndicator } from "./indicatorStore.js";

// ─── PBoC monthly liquidity summary ──────────────────────────────────────────
//
// The PBoC posts one page a month, ~2 days after month end: "YYYY年M月中央银行
// 各项工具流动性投放情况" — money injected, withdrawn and net injected by each
// tool (MLF, PSL, reverse repos, …). Its bank-lending rows add up to the change
// in the balance-sheet line we chart ("claims on other depository
// corporations"), which PBoC only publishes ~10–15 days after month end. So
// these pages fill in the latest month(s) early.
//
// Reading: the page text goes to Claude (Haiku), forced to answer through a
// tool with a fixed JSON schema, so a change in the page's layout or row
// labels doesn't break it. The answer is checked (unit, rows add up) before
// it's stored. Each month is read once and kept in the database; Refresh only
// reads months that aren't stored yet. If anything fails, nothing is stored
// and the chart simply stops at the last official month.

const PBOC_BASE = "https://www.pbc.gov.cn";
const LIST_PATH = "/zhengcehuobisi/125207/125213/5727710/index.html";
const STORE = "pbocFlows";
const MODEL = "claude-haiku-5-5";

// PBoC pages are fetched directly (not through fetchWithRetry, which is routed
// through the shared FRED rate limiter). The site expects a browser-like UA.
export async function pbocGet(path: string): Promise<string> {
  const url = path.startsWith("http") ? path : PBOC_BASE + path;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40_000);
    try {
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; AheadOfTheTurn/1.0)" },
      });
      if (resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        const utf8 = buf.toString("utf8");
        if (!utf8.includes("�")) return utf8;
        return new TextDecoder("gb18030").decode(buf);
      }
      lastErr = new Error(`HTTP ${resp.status}`);
      if (resp.status < 500 && resp.status !== 429) break;
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  throw new Error(`PBoC fetch failed for ${url}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

export type FlowKind = "bank_lending" | "government_bonds" | "treasury_cash" | "reserve_ratio" | "other";

export interface PbocFlowRow {
  tool: string;
  kind: FlowKind;
  injected: number | null;
  withdrawn: number | null;
  net: number | null;
}

export interface PbocFlowMonth {
  month: string; // YYYY-MM
  url: string;
  rows: PbocFlowRow[];
  bankLendingNetYuan: number; // sum of bank-lending rows' net, in yuan
  readAt: number;
}

export type PbocFlowStore = Record<string, PbocFlowMonth>;

function pageText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

const TOOL = {
  name: "record_table",
  description: "Record the liquidity table from the page.",
  input_schema: {
    type: "object",
    properties: {
      unit: { type: "string", description: "The table's unit exactly as printed, e.g. 亿元" },
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: {
            tool: { type: "string", description: "Tool name as printed" },
            kind: { type: "string", enum: ["bank_lending", "government_bonds", "treasury_cash", "reserve_ratio", "other"] },
            injected: { type: ["number", "null"] },
            withdrawn: { type: ["number", "null"] },
            net: { type: ["number", "null"] },
          },
          required: ["tool", "kind", "injected", "withdrawn", "net"],
        },
      },
    },
    required: ["unit", "rows"],
  },
};

const PROMPT = `This is a page from the People's Bank of China website: the monthly table of liquidity injected (投放), withdrawn (回笼) and net injected (净投放) by each central bank tool.
Record every row of the table. Use null where the table shows "-". Negative numbers stay negative.
kind: bank_lending = any lending to banks: SLF, MLF, PSL, other structural tools, and every kind of reverse repo (overnight, 7-day, short-term, other-term, outright/买断式). government_bonds = 国债买卖. treasury_cash = 中央国库现金管理. reserve_ratio = 存款准备金率. other = anything else.

PAGE TEXT:
`;

async function readWithClaude(text: string): Promise<{ unit: string; rows: PbocFlowRow[] }> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("ANTHROPIC_API_KEY not set");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2000,
        tools: [TOOL],
        tool_choice: { type: "tool", name: TOOL.name },
        messages: [{ role: "user", content: PROMPT + text }],
      }),
    });
    if (!resp.ok) throw new Error(`Claude HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    const json = (await resp.json()) as { content: Array<{ type: string; input?: unknown }> };
    const block = json.content.find((b) => b.type === "tool_use");
    if (!block?.input) throw new Error("Claude returned no table");
    return block.input as { unit: string; rows: PbocFlowRow[] };
  } finally {
    clearTimeout(timer);
  }
}

function checkTable(month: string, t: { unit: string; rows: PbocFlowRow[] }): number {
  if (!t.unit?.includes("亿")) throw new Error(`${month}: unit is "${t.unit}", expected 亿元`);
  if (!Array.isArray(t.rows) || t.rows.length < 5) throw new Error(`${month}: only ${t.rows?.length ?? 0} rows`);
  const lending = t.rows.filter((r) => r.kind === "bank_lending");
  if (lending.length < 4) throw new Error(`${month}: only ${lending.length} bank-lending rows`);
  for (const r of t.rows) {
    if (r.injected != null && r.withdrawn != null && r.net != null && Math.abs(r.injected - r.withdrawn - r.net) > 1) {
      throw new Error(`${month}: row ${r.tool} doesn't add up (${r.injected} − ${r.withdrawn} ≠ ${r.net})`);
    }
  }
  return lending.reduce((s, r) => s + (r.net ?? 0), 0) * 1e8;
}

/**
 * Stored monthly summaries, plus any month after `afterMonth` (YYYY-MM) that
 * PBoC has posted but we haven't read yet. Never throws: on failure it logs and
 * returns what's stored, with the error message.
 */
export async function getPbocFlows(afterMonth: string): Promise<{ store: PbocFlowStore; error: string | null }> {
  const store = (await readIndicator<PbocFlowStore>(STORE)) ?? {};
  try {
    const list = await pbocGet(LIST_PATH);
    const links = new Map<string, string>();
    for (const m of list.matchAll(/href=["']([^"']+)["'][^>]*>\s*(\d{4})年(\d{1,2})月[^<]*流动性/g)) {
      links.set(`${m[2]}-${m[3]!.padStart(2, "0")}`, m[1]!);
    }
    if (links.size === 0) throw new Error("no monthly summary links on the PBoC list page");
    const todo = [...links.keys()].filter((ym) => ym > afterMonth && !store[ym]).sort();
    for (const ym of todo) {
      const url = links.get(ym)!;
      const table = await readWithClaude(pageText(await pbocGet(url)));
      const bankLendingNetYuan = checkTable(ym, table);
      store[ym] = { month: ym, url, rows: table.rows, bankLendingNetYuan, readAt: Math.floor(Date.now() / 1000) };
      await writeIndicator(STORE, store);
      logger.info({ month: ym, bankLendingNetYuan }, "PBoC monthly liquidity summary read");
    }
    return { store, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ err: msg }, "PBoC monthly liquidity summary failed");
    return { store, error: msg };
  }
}
