export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  // Accept browser requests only from the same site hosting this function.
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host || new URL(origin).host !== host) {
    return res.status(403).json({ error: "Origin not allowed" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return res.status(503).json({ error: "Telegram is not configured on the server" });
  }

  const body = req.body || {};
  const type = body.type;
  if (type !== "digest") {
    return res.status(400).json({ error: "Invalid alert type" });
  }

  const symbol = String(body.symbol || "").replace(/[^A-Z0-9]/g, "").slice(0, 16);
  const timeframe = String(body.timeframe || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  const clean = (value, max = 120) => String(value || "").replace(/[<>]/g, "").slice(0, max);
  const message = [
    "📊 JOHN'S MARKET LAB — DAILY RESEARCH SUMMARY",
    "Market: " + symbol + " · Timeframe: " + (timeframe || "—"),
    clean(body.status, 100) || "Scheduled research snapshot",
    "",
    clean(body.note, 180) || "Educational model summary only.",
    "",
    "Scheduled delivery: 09:00 and 21:00 West Africa Time.",
    "This is not a trading instruction."
  ].join("\n");
  if (!symbol) return res.status(400).json({ error: "Invalid market symbol" });

  try {
    const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: message })
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      return res.status(502).json({ error: "Telegram could not deliver the alert" });
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    return res.status(502).json({ error: "Telegram request failed" });
  }
}
