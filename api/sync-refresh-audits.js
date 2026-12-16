// api/sync-refresh-audits.js
// Called by the Google Sheet "Daily update" AFTER the branch data is synced.
// POST { storeCode, addNew?: boolean }
// For every RUNNING audit of that store:
//   - products still "not_started" and not counted get the new stock + bin
//   - counted / approved / skipped / recount products stay as they are
//   - addNew = true also adds products that are in the store but not in the audit yet
//   - removeMissing = true: products not in the sheet are removed from the audit if nobody worked on them,
//     and hidden from the web if they are already finished (approved/skipped). Nothing finished is ever deleted.
import crypto from "crypto";
import pool from "../lib/db.js";
import { logAction } from "../lib/auth.js";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

function keyOk(req) {
  const given = String(req.headers["x-sync-key"] || "").trim();
  const expected = String(process.env.SYNC_API_KEY || "").trim();
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!keyOk(req)) return res.status(401).json({ error: "Bad sync key" });

  const storeCode = String(req.body?.storeCode || "").trim();
  const addNew = req.body?.addNew === true;
  const removeMissing = req.body?.removeMissing === true;
  if (!storeCode) return res.status(400).json({ error: "storeCode is required." });

  const client = await pool.connect();
  try {
    const st = await client.query(
      `SELECT id FROM stores WHERE (code = $1 OR id = $1) AND is_active = TRUE LIMIT 1`,
      [storeCode]
    );
    if (!st.rows[0]) return res.status(404).json({ error: `Store not found: ${storeCode}` });
    const storeId = st.rows[0].id;

    const au = await client.query(
      `SELECT id FROM audits WHERE store_id = $1 AND status = 'in_progress'`,
      [storeId]
    );
    const ids = au.rows.map((r) => r.id);
    if (ids.length === 0) {
      return res.status(200).json({ audits: 0, updated: 0, added: 0, locked: 0, removed: 0, keptMissing: 0 });
    }

    await client.query("BEGIN");

    const upd = await client.query(
      `UPDATE audit_items ai
          SET snapshot_qty = sp.system_qty,
              bin = COALESCE(NULLIF(sp.default_bin, ''), ai.bin)
         FROM store_products sp
        WHERE ai.audit_id = ANY($1::text[])
          AND ai.status = 'not_started'
          AND ai.physical_count IS NULL
          AND sp.store_id = $2::text
          AND sp.product_id = ai.product_id
          AND (ai.snapshot_qty IS DISTINCT FROM sp.system_qty
               OR ai.bin IS DISTINCT FROM COALESCE(NULLIF(sp.default_bin, ''), ai.bin))`,
      [ids, storeId]
    );

    let added = 0;
    if (addNew) {
      const ins = await client.query(
        `INSERT INTO audit_items (id, audit_id, product_id, bin, snapshot_qty)
         SELECT 'ITM-' || au.id || '-' || substr(md5(random()::text || p.id || au.id), 1, 8),
                au.id, p.id, sp.default_bin, sp.system_qty
           FROM audits au
           JOIN store_products sp ON sp.store_id = au.store_id
           JOIN products p ON p.id = sp.product_id
          WHERE au.id = ANY($1::text[])
            AND NOT EXISTS (
              SELECT 1 FROM audit_items ai WHERE ai.audit_id = au.id AND ai.product_id = p.id
            )`,
        [ids]
      );
      added = ins.rowCount;
    }

    // removeMissing: products that are no longer in the store (sheet) are taken out of the running audit,
    // but ONLY if nobody has worked on them yet (no count, no photo). Audited products are never deleted.
    let removed = 0;
    let hidden = 0;
    if (removeMissing) {
      const del = await client.query(
        `DELETE FROM audit_items ai
          WHERE ai.audit_id = ANY($1::text[])
            AND ai.status = 'not_started'
            AND ai.physical_count IS NULL
            AND ai.photo_url IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM store_products sp
               WHERE sp.store_id = $2::text AND sp.product_id = ai.product_id
            )`,
        [ids, storeId]
      );
      removed = del.rowCount;

      // products that came back into the sheet are shown again
      await client.query(
        `UPDATE audit_items ai SET hidden_from_planner = FALSE
          WHERE ai.audit_id = ANY($1::text[]) AND ai.hidden_from_planner = TRUE
            AND EXISTS (SELECT 1 FROM store_products sp
                         WHERE sp.store_id = $2::text AND sp.product_id = ai.product_id)`,
        [ids, storeId]
      );
      // every product that already has audit work (counted, photo, awaiting approval, recount, approved, skipped)
      // and is not in the sheet is HIDDEN from the web; the record (count, photo, approval) stays safe in the database
      const hid = await client.query(
        `UPDATE audit_items ai SET hidden_from_planner = TRUE
          WHERE ai.audit_id = ANY($1::text[]) AND ai.hidden_from_planner = FALSE
            AND (ai.status <> 'not_started' OR ai.physical_count IS NOT NULL OR ai.photo_url IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM store_products sp
                             WHERE sp.store_id = $2::text AND sp.product_id = ai.product_id)`,
        [ids, storeId]
      );
      hidden = hid.rowCount;
    }
    // products not in the sheet that are still visible because their review is not finished
    const km = await client.query(
      `SELECT count(*)::int AS n FROM audit_items ai
        WHERE ai.audit_id = ANY($1::text[])
          AND ai.hidden_from_planner = FALSE
          AND NOT EXISTS (
            SELECT 1 FROM store_products sp
             WHERE sp.store_id = $2::text AND sp.product_id = ai.product_id
          )`,
      [ids, storeId]
    );

    const lk = await client.query(
      `SELECT count(*)::int AS n FROM audit_items
        WHERE audit_id = ANY($1::text[]) AND status <> 'not_started' AND hidden_from_planner = FALSE`,
      [ids]
    );

    // the audit screen shows this time as the snapshot time
    await client.query(`UPDATE audits SET snapshot_locked_at = now() WHERE id = ANY($1::text[])`, [ids]);

    await logAction(client, { id: null, name: "Google Sheet sync", role: "system" }, {
      action: "AUDITS_REFRESHED",
      details: `Daily update for store ${storeId}: ${ids.length} running audit(s), ${upd.rowCount} updated, ${added} added, ${removed} removed, ${hidden} hidden.`,
    });

    await client.query("COMMIT");
    return res.status(200).json({
      audits: ids.length,
      updated: upd.rowCount,
      added,
      locked: lk.rows[0].n,
      removed,
      hidden,
      keptMissing: km.rows[0].n,
    });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("sync-refresh-audits error", e);
    return res.status(500).json({ error: "Server error" });
  } finally {
    client.release();
  }
}