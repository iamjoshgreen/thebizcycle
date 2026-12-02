import { Router } from "express";
import { fetchChinaGoldPayload, type ChinaGoldPayload } from "../lib/chinaGoldFetcher.js";
import { readIndicator, writeIndicator } from "../lib/indicatorStore.js";
import { dedupeRefresh } from "../lib/refreshDedup.js";

const router = Router();
const NAME = "chinaGold";

router.get("/china-gold", async (req, res) => {
  try {
    const data = await readIndicator<ChinaGoldPayload>(NAME);
    if (!data) {
      res.status(404).json({ error: "no data" });
      return;
    }
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "Error reading china-gold data from database");
    res.status(500).json({ error: "Failed to read China liquidity vs gold data" });
  }
});

router.post("/china-gold/refresh", async (req, res) => {
  try {
    const payload = await dedupeRefresh(NAME, async () => {
      const p = await fetchChinaGoldPayload();
      await writeIndicator(NAME, p);
      return p;
    });
    res.json(payload);
  } catch (err) {
    req.log.error({ err }, "Error refreshing china-gold data");
    const msg = err instanceof Error ? err.message : "Unknown error";
    res.status(502).json({ error: `Failed to refresh China liquidity vs gold data: ${msg}` });
  }
});

export default router;
