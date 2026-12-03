// api/sync-branch-replace.js
// Makes a store's product list EXACTLY equal to the sheet.
// Flow used by the sheet:  step "start" -> send all rows with /api/sync-branch -> step "finish"
//   start : returns the server time ("since")
//   finish: products of this store that were NOT touched since "since" are the ones missing from the sheet.
//           confirm=false  -> only tells how many would be removed
//           confirm=true   -> removes them from the store (the common products table is not touched)
// Old audits are safe: their items are separate copies (audit_items).
import crypto from "crypto";
import pool from "../lib/db.js";
import { logAction } from "../lib/auth.js";

function keyOk(req) {
  const given = String(req.headers["x-sync-key"] || "").trim();
  const expected = String(process.env.SYNC_API_KEY || "").trim();
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!keyOk(req)) return res.status(401).json({ error: "Bad sync key" });

  const { storeCode, step, since, confirm } = req.body || {};
  const code = String(storeCode || "").trim();
  if (!code) return res.status(400).json({ error: "storeCode is required." });

  try {
    const st = await pool.query(
      `SELECT id FROM stores WHERE (code = $1 OR id = $1) AND is_active = TRUE LIMIT 1`,
      [code]
    );
    if (!st.rows[0]) return res.status(404).json({ error: `Store not found: ${code}` });
    const storeId = st.rows[0].id;

    if (step === "start") {
      const t = await pool.query(`SELECT clock_timestamp() AS since`);
      return res.status(200).json({ since: t.rows[0].since });
    }

    if (step === "finish") {
      if (!since || Number.isNaN(Date.parse(since))) {
        return res.status(400).json({ error: "since is required." });
      }
      const c = await pool.query(
        `SELECT count(*) FILTER (WHERE updated_at >= $2::timestamptz)::int AS kept,
                count(*) FILTER (WHERE updated_at IS NULL OR updated_at < $2::timestamptz)::int AS stale
           FROM store_products WHERE store_id = $1`,
        [storeId, since]
      );
      const { kept, stale } = c.rows[0];
      if (kept === 0) {
        return res.status(400).json({ error: "Is sync mein koi product nahi aaya, isliye kuch nahi hataya." });
      }
      if (confirm !== true) {
        return res.status(200).json({ toRemove: stale, totalAfter: kept });
      }
      const del = await pool.query(
        `DELETE FROM store_products
          WHERE store_id = $1 AND (updated_at IS NULL OR updated_at < $2::timestamptz)`,
        [storeId, since]
      );
      await logAction(pool, { id: null, name: "Google Sheet sync", role: "system" }, {
        action: "SHEET_REPLACE_BRANCH",
        details: `Store ${storeId}: ${del.rowCount} products removed (not in sheet), ${kept} remain.`,
      });
      return res.status(200).json({ removed: del.rowCount, totalAfter: kept });
    }

    return res.status(400).json({ error: "Unknown step." });
  } catch (e) {
    console.error("sync-branch-replace error", e);
    return res.status(500).json({ error: "Server error" });
  }
}