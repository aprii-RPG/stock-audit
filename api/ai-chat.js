import { requireUser, logAction } from "../lib/auth.js";
import pool from "../lib/db.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const user = await requireUser(req, res, ["back office", "admin"]);
  if (!user) return;

  const prompt = String(req.body?.prompt || "").trim();
  if (!prompt) return res.status(400).json({ error: "Prompt is required." });
  if (prompt.length > 6000) return res.status(400).json({ error: "Prompt is too long." });

  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(503).json({ error: "GEMINI_API_KEY is not configured." });
  }

  const context = req.body?.context && typeof req.body.context === "object"
    ? JSON.stringify(req.body.context).slice(0, 50000)
    : "";

  const systemInstruction =
    "You are an inventory audit analyst for a stock-audit application. " +
    "Use only the supplied audit data. Clearly distinguish facts from recommendations, " +
    "identify high-risk items or branches, and give concise, actionable management summaries. " +
    "Do not invent missing figures.";

  try {
    let response;
    let data;
    let lastProviderError = "";
    for (const model of ["gemini-2.5-flash", "gemini-2.0-flash"]) {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{
              role: "user",
              parts: [{ text: `AUDIT DATA:\n${context}\n\nUSER REQUEST:\n${prompt}` }],
            }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 3000,
            },
          }),
        }
      );
      data = await response.json();
      if (response.ok) break;
      lastProviderError = data?.error?.message || `HTTP ${response.status}`;
      console.error(`Gemini ${model} error`, lastProviderError);
      if (![404, 400].includes(response.status)) break;
    }

    if (!response?.ok) {
      return res.status(502).json({
        error: "AI provider request failed.",
        providerError: String(lastProviderError || "").slice(0, 500),
      });
    }

    const answer = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || "")
      .join("")
      .trim();
    if (!answer) return res.status(502).json({ error: "AI provider returned no answer." });

    await logAction(pool, user, {
      action: "AI_REPORT_GENERATED",
      details: `AI analysis requested: ${prompt.slice(0, 180)}`,
    });

    return res.status(200).json({ answer });
  } catch (error) {
    console.error("AI chat error", error);
    return res.status(500).json({ error: "Server could not complete the AI request." });
  }
}
