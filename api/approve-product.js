import pool from "../lib/db.js";
import { requireUser, logAction } from "../lib/auth.js";
import { ITEM_SELECT, toAuditItem } from "../lib/mappers.js";

const VALID_REASONS = new Set([
  "expired",
  "damaged",
  "theft_loss",
  "wrong_billing",
  "purchase_not_entered",
  "return_not_entered",
  "wrong_batch",
  "none",
]);
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  let client;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (!["admin", "back office"].includes(String(user.role).trim().toLowerCase())) {
      return res.status(403).json({ error: "Only admin and back-office users can approve products." });
    }

    const {
      itemId,
      auditId,
      productId,
      reason = "none",
      reasonNote,
      zeroStockApproval = false,
      aiApproved = false,
    } = req.body || {};
    if (!itemId && (!auditId || !productId)) {
      return res.status(400).json({ error: "itemId is required." });
    }
    if (!VALID_REASONS.has(reason)) {
      return res.status(400).json({ error: "Invalid difference reason." });
    }
    if (reasonNote !== undefined && typeof reasonNote !== "string") {
      return res.status(400).json({ error: "Reason note must be text." });
    }
    if (typeof zeroStockApproval !== "boolean") {
      return res.status(400).json({ error: "Invalid zero-stock approval request." });
    }
    if (typeof aiApproved !== "boolean") {
      return res.status(400).json({ error: "Invalid AI approval request." });
    }
    const cleanReasonNote = typeof reasonNote === "string" ? reasonNote.trim().slice(0, 500) : null;

    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT i.id, i.snapshot_qty, i.sales_after_cutoff, i.returns_after_cutoff,
              i.purchases_after_cutoff, i.physical_count, i.photo_url, p.name AS product_name,
              a.name AS audit_name, i.audit_id, i.product_id
         FROM audit_items i
         JOIN audits a ON a.id = i.audit_id
         JOIN products p ON p.id = i.product_id
        WHERE ${itemId ? "i.id = $1" : "i.audit_id = $1 AND i.product_id = $2"}
        FOR UPDATE OF i`,
      itemId ? [itemId] : [auditId, productId]
    );
    const item = result.rows[0];
    if (!item) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Audit item not found." });
    }
    if (zeroStockApproval && Number(item.physical_count) !== 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Zero-stock approval is only allowed when the physical count is zero." });
    }

    const updatedStatus = await client.query(
      `UPDATE audit_items SET
         status = 'approved',
         difference_reason = $2,
         difference_reason_note = $4,
         approved_by_name = $3,
         approved_at = now(),
         photo_status = CASE WHEN $5::boolean THEN 'none' ELSE CASE WHEN photo_url IS NULL THEN 'none' ELSE 'approved' END END,
         ai_status = CASE WHEN $5::boolean THEN 'approved' ELSE ai_status END,
         ai_note = CASE WHEN $5::boolean THEN $4 ELSE ai_note END,
         ai_checked_at = CASE WHEN $5::boolean THEN now() ELSE ai_checked_at END
      WHERE id = $1
       RETURNING id, status`,
      [item.id, reason, user.name, cleanReasonNote, aiApproved]
    );
    if (updatedStatus.rowCount !== 1 || updatedStatus.rows[0].status !== "approved") {
      throw new Error("Approval did not update the audit item status.");
    }

    await logAction(client, user, {
      action: aiApproved ? "AI_PRODUCT_APPROVED" : (zeroStockApproval ? "ZERO_STOCK_APPROVED" : "PRODUCT_APPROVED"),
      details: `${aiApproved ? "AI exact-match product" : (zeroStockApproval ? "Zero-stock product" : "Product")} approved by ${user.name}. Reason: ${reason}${
        cleanReasonNote ? `. Note: ${cleanReasonNote}` : ""
      }`,
      auditId: item.audit_id,
      auditName: item.audit_name,
      productId: item.product_id,
      productName: item.product_name,
    });

    const updated = await client.query(
      `${ITEM_SELECT} WHERE i.id = $1`,
      [item.id]
    );
    await client.query("COMMIT");
    return res.status(200).json({ item: toAuditItem(updated.rows[0], false) });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("approve-product error", error);
    return res.status(500).json({ error: "Could not approve this audit item." });
  } finally {
    client?.release();
  }
}
