import pool from "../lib/db.js";
import { requireUser, logAction } from "../lib/auth.js";
import { ITEM_SELECT, toAuditItem } from "../lib/mappers.js";
import { signedGetUrl, r2Configured } from "../lib/r2.js";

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

function extractJson(text) {
  const cleaned = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("AI returned no JSON decision.");
  return JSON.parse(match[0]);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const user = await requireUser(req, res, ["back office", "admin"]);
  if (!user) return;

  const itemId = String(req.body?.itemId || "").trim();
  if (!itemId) return res.status(400).json({ error: "itemId is required." });

  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return res.status(503).json({ error: "GEMINI_API_KEY is not configured." });
  if (!r2Configured()) return res.status(503).json({ error: "Photo storage is not configured." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT i.*, p.name AS product_name, p.pack, p.company,
              i.snapshot_qty - i.sales_after_cutoff + i.returns_after_cutoff + i.purchases_after_cutoff AS expected_qty,
              a.name AS audit_name
         FROM audit_items i
         JOIN products p ON p.id = i.product_id
         JOIN audits a ON a.id = i.audit_id
        WHERE i.id = $1
        FOR UPDATE OF i`,
      [itemId]
    );
    const item = result.rows[0];
    if (!item) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Audit item not found." });
    }
    if (item.status === "approved") {
      await client.query("ROLLBACK");
      return res.status(200).json({
        decision: "approved",
        confidence: 1,
        reason: item.difference_reason || "none",
        reasonNote: item.difference_reason_note || "This item is already approved.",
      });
    }
    if (item.status === "recount") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This item is already awaiting recount." });
    }
    if (item.physical_count === null) {
      await client.query("ROLLBACK");
      return res.status(200).json({
        decision: "not_approved",
        confidence: 1,
        reason: "none",
        reasonNote: "AI could not approve: no physical quantity was submitted.",
      });
    }
    if (!item.photo_url) {
      await client.query("ROLLBACK");
      return res.status(200).json({
        decision: "not_approved",
        confidence: 1,
        reason: "none",
        reasonNote: "AI could not approve: no shelf photo is available.",
      });
    }

    const signedUrl = await signedGetUrl(item.photo_url, 300);
    const photoResponse = await fetch(signedUrl);
    if (!photoResponse.ok) throw new Error("Could not retrieve the audit photo.");
    const photoBuffer = Buffer.from(await photoResponse.arrayBuffer());
    if (photoBuffer.length > 8_000_000) throw new Error("Audit photo is too large for AI review.");

    const prompt =
      "Analyze this audit shelf photo and the supplied quantities. " +
      "Count visible product units and compare the photo count with physical_count. " +
      "Verify that the photographed product name, pack, and company match the supplied audit product. " +
      "Set productMatch to true only when the photographed product is clearly the same audit product. " +
      "Set productMatch to false for a different brand, pack, or unidentified product. " +
      "Do not claim exact count when the photo is unclear, cropped, blurred, or obstructed. " +
      "Approve only if productMatch is true, the photo clearly supports physical_count, and photoCount equals physical_count. " +
      "A discrepancy reason may be none, expired, damaged, theft_loss, wrong_billing, " +
      "purchase_not_entered, return_not_entered, or wrong_batch. " +
      "Use none only when physical_count exactly matches expected quantity and no photo damage/loss evidence is evident. " +
      "Return only one JSON object with keys: decision ('approved' or 'not_approved'), " +
      "confidence (0 to 1), photoCount (number or null), productMatch (true or false), reason (valid reason code), reasonNote (short evidence-based explanation). " +
      `Product: ${item.product_name}; pack: ${item.pack || "unknown"}; company: ${item.company || "unknown"}; ` +
      `snapshot quantity: ${item.snapshot_qty}; expected quantity after cutoff: ${item.expected_qty}; ` +
      `physical_count: ${item.physical_count}; current status: ${item.status}.`;

    let aiResponse;
    let aiData;
    for (const model of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      aiResponse = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { text: prompt },
                { inlineData: { mimeType: "image/jpeg", data: photoBuffer.toString("base64") } },
              ],
            }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 500 },
          }),
        }
      );
      aiData = await aiResponse.json();
      if (aiResponse.ok) break;
      const providerMessage = aiData?.error?.message || `HTTP ${aiResponse.status}`;
      console.error(`Gemini AI approval ${model} error`, providerMessage);
      if (![404, 400].includes(aiResponse.status)) break;
    }
    if (!aiResponse?.ok) {
      const providerMessage = aiData?.error?.message || "Unknown provider error";
      return res.status(502).json({
        error: "AI provider could not review the photo.",
        providerError: String(providerMessage).slice(0, 500),
      });
    }
    const text = aiData?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("")
      .trim();

    let decision;
    try {
      decision = extractJson(text);
    } catch (error) {
      console.error("AI approval JSON parse error", error, text);
      return res.status(502).json({ error: "AI returned an invalid approval decision." });
    }

    const confidence = Number(decision.confidence);
    const photoCount = decision.photoCount === null || decision.photoCount === undefined
      ? null
      : Number(decision.photoCount);
    const productMatch = decision.productMatch === true;
    let reason = VALID_REASONS.has(decision.reason) ? decision.reason : "none";
    const countMatches = Number.isFinite(photoCount) && photoCount === Number(item.physical_count);
    const snapshotQty = Number(item.snapshot_qty) || 0;
    const expectedQty = Number(item.expected_qty) || 0;
    const physicalQty = Number(item.physical_count) || 0;
    const quantityDifference = physicalQty - expectedQty;

    if (reason === "none" && quantityDifference < 0) reason = "theft_loss";
    if (reason === "none" && quantityDifference > 0) reason = "purchase_not_entered";

    const quantityConclusion =
      quantityDifference === 0
        ? `Physical quantity (${physicalQty}) matches the snapshot-adjusted expected quantity (${expectedQty}).`
        : quantityDifference < 0
        ? `Shortage detected: physical quantity (${physicalQty}) is ${Math.abs(quantityDifference)} less than the snapshot-adjusted expected quantity (${expectedQty}).`
        : `Excess detected: physical quantity (${physicalQty}) is ${quantityDifference} more than the snapshot-adjusted expected quantity (${expectedQty}).`;
    const aiEvidence = String(decision.reasonNote || "").trim();
    const reasonNote = `${quantityConclusion}${aiEvidence ? ` AI photo evidence: ${aiEvidence}` : " AI verified the shelf photo against the physical count."}`.slice(0, 500);
    const shouldApprove =
      decision.decision === "approved" &&
      Number.isFinite(confidence) &&
      confidence >= 0.85 &&
      countMatches &&
      productMatch;

    if (shouldApprove) {
      await client.query(
        `UPDATE audit_items SET
           status = 'approved',
           difference_reason = $2,
           difference_reason_note = $3,
           approved_by_name = $4,
           approved_at = now(),
           photo_status = 'approved',
           ai_status = 'approved',
           ai_note = $3,
           ai_photo_count = $5,
           ai_checked_at = now()
         WHERE id = $1`,
        [itemId, reason, reasonNote, user.name, photoCount]
      );
      await logAction(client, user, {
        action: "AI_PRODUCT_APPROVED",
        details: `AI approved ${item.product_name}. Product image matched: yes; photo count: ${photoCount}; physical count: ${item.physical_count}; confidence: ${confidence}; reason: ${reason}. ${reasonNote}`,
        auditId: item.audit_id,
        auditName: item.audit_name,
        productId: item.product_id,
        productName: item.product_name,
      });

      const updated = await client.query(`${ITEM_SELECT} WHERE i.id = $1`, [itemId]);
      await client.query("COMMIT");
      return res.status(200).json({
        item: toAuditItem(updated.rows[0], false),
        decision: "approved",
        confidence,
        photoCount,
        productMatch,
        reason,
        reasonNote,
        snapshotQty,
        expectedQty,
        physicalQty,
        quantityDifference,
      });
    }

    await logAction(client, user, {
      action: "AI_APPROVAL_REJECTED",
      details: `AI did not approve ${item.product_name}. Product image matched: ${productMatch ? "yes" : "no"}; photo count: ${photoCount ?? "unknown"}; physical count: ${item.physical_count}; confidence: ${Number.isFinite(confidence) ? confidence : "unknown"}; reason: ${reason}. ${mismatchNote}`,
      auditId: item.audit_id,
      auditName: item.audit_name,
      productId: item.product_id,
      productName: item.product_name,
    });
    const aiStatus = countMatches ? "uncertain" : "photo_mismatch";
    const mismatchNote = !productMatch
      ? `Product name/image verification failed. The photographed product does not clearly match ${item.product_name}. ${reasonNote}`
      : reasonNote;
    await client.query(
      `UPDATE audit_items SET
         ai_status = $2,
         ai_note = $3,
         ai_photo_count = $4,
         ai_checked_at = now()
       WHERE id = $1`,
      [itemId, aiStatus, mismatchNote, photoCount]
    );
    const updated = await client.query(`${ITEM_SELECT} WHERE i.id = $1`, [itemId]);
    await client.query("COMMIT");
    return res.status(200).json({
      item: toAuditItem(updated.rows[0], false),
      decision: "not_approved",
      confidence: Number.isFinite(confidence) ? confidence : 0,
      photoCount,
      productMatch,
      reason,
      reasonNote: mismatchNote,
      snapshotQty,
      expectedQty,
      physicalQty,
      quantityDifference,
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("ai-approve-product error", error);
    return res.status(500).json({ error: "Could not complete AI approval." });
  } finally {
    client.release();
  }
}
