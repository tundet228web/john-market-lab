const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp"]);

function send(res, status, body) {
  res.status(status).setHeader("Cache-Control", "no-store").json(body);
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
  if (!process.env.OPENAI_API_KEY) {
    return send(res, 503, { error: "Advanced image analysis is not configured yet. The site owner must add OPENAI_API_KEY to the Vercel project environment variables." });
  }

  try {
    const image = req.body && req.body.image;
    if (typeof image !== "string") return send(res, 400, { error: "Please attach a chart screenshot." });
    const match = image.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match || !ALLOWED.has(match[1])) return send(res, 400, { error: "Use a PNG, JPG or WEBP screenshot." });
    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return send(res, 413, { error: "Screenshot must be no larger than 3 MB." });

    const prompt = [
      "You are a cautious chart-image reading assistant for an educational market-study website.",
      "Read only what is visibly supported by the screenshot. Identify the instrument, timeframe, current visible price, and whether the visible setup is bullish, bearish, or unclear if possible.",
      "Return one hypothetical study scenario, not a trade instruction. Give Entry, Take Profit, Stop Loss, and Invalidation only when supported by the screenshot. Entry must be the clearly readable current/last price shown on the chart, never a suggested order price. Give Take Profit, Stop Loss, and Invalidation as exact price levels only when the price scale and chart structure are readable and the levels are reasonably supported by visible swing structure/support/resistance.",
      "Never invent a price, assume an unreadable axis, promise a win rate, or claim certainty. If the chart is cropped, blurry, or ambiguous, return null for the affected level and explain what is unreadable.",
      "Take profit should be a plausible nearby structural target; stop loss should be beyond the relevant structure; invalidation should state the price/condition that disproves the scenario. Include whether the scenario is bullish/bearish/unclear and a concise rationale.",
      "Respond with JSON only using keys: direction, instrument, timeframe, entry, entryDetail, takeProfit, takeProfitDetail, stopLoss, stopLossDetail, invalidation, invalidationDetail, summary. Use strings or null for levels. Do not include markdown."
    ].join(" ");

    const upstream = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + process.env.OPENAI_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.CHART_VISION_MODEL || "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 700,
        response_format: { type: "json_object" },
        messages: [{
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: image, detail: "high" } }
          ]
        }]
      })
    });

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      const message = data.error && data.error.message ? data.error.message : "Vision provider request failed.";
      return send(res, 502, { error: message.slice(0, 240) });
    }
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) return send(res, 502, { error: "The vision service returned no chart analysis." });
    const result = JSON.parse(raw);
    const clean = value => typeof value === "string" && value.trim() ? value.trim().slice(0, 180) : null;
    return send(res, 200, {
      entry: clean(result.entry) || "Not established",
      entryDetail: clean(result.entryDetail) || "A readable current price was not available.",
      takeProfit: clean(result.takeProfit) || "Not established",
      takeProfitDetail: clean(result.takeProfitDetail) || "Not readable from this screenshot.",
      stopLoss: clean(result.stopLoss) || "Not established",
      stopLossDetail: clean(result.stopLossDetail) || "Not readable from this screenshot.",
      invalidation: clean(result.invalidation) || "Not established",
      invalidationDetail: clean(result.invalidationDetail) || "Not readable from this screenshot.",
      summary: [clean(result.direction), clean(result.instrument), clean(result.timeframe), clean(result.summary)].filter(Boolean).join(" · ") || "The screenshot did not provide enough reliable information."
    });
  } catch (error) {
    return send(res, 500, { error: "Could not analyse this screenshot. Please try a clearer image." });
  }
};
