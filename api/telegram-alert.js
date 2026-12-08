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
  if (!["capacity", "complete", "prediction", "journey_start"].includes(type)) {
    return res.status(400).json({ error: "Invalid alert type" });
  }

  const symbol = String(body.symbol || "").replace(/[^A-Z0-9]/g, "").slice(0, 16);
  const timeframe = String(body.timeframe || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8);
  const direction = body.direction === "Demand to supply" ? body.direction :
    body.direction === "Supply to demand" ? body.direction : "Not specified";
  let message = "";
  if (type === "prediction") {
    const clean = (value, max = 120) => String(value || "").replace(/[<>]/g, "").slice(0, max);
    message = [
      "📊 JOHN'S MARKET LAB — AUTOMATIC HOURLY STUDY",
      "Market: " + symbol + " · Timeframe: " + (timeframe || "—"),
      "",
      "Observation region: " + clean(body.observation),
      "Invalidation reference: " + clean(body.invalidation),
      "Destination study region: " + clean(body.destination),
      "",
      "Educational chart-study references only — not trade instructions or guaranteed outcomes."
    ].join("\n");
  } else if (type === "journey_start") {
    const price = Number(body.price);
    message = [
      "🧭 JOHN STARTED A NEW JOURNEY",
      "",
      "Market: " + symbol,
      "Timeframe: " + (timeframe || "—"),
      "Journey: " + direction,
      "Starting market price: " + (Number.isFinite(price) && price > 0 ? price.toLocaleString("en-US", { maximumFractionDigits: 8 }) : "Unavailable"),
      "",
      "Automatic market-model status notification."
    ].join("\n");
  } else {else {
    const capacity = Number(body.capacity);
    const occupancy = Number(body.occupancy);
    if (!symbol || !Number.isFinite(capacity) || capacity <= 0 ||
        !Number.isFinite(occupancy) || occupancy < 0) {
      return res.status(400).json({ error: "Invalid journey details" });
    }
    const title = type === "capacity"
      ? "👜 JOHN'S MARKET LAB — BAG CAPACITY REACHED"
      : "✅ JOHN'S MARKET LAB — JOURNEY COMPLETED";
    const detail = type === "capacity"
      ? "The simulated bag has reached 100% capacity. John may still be travelling to the destination."
      : "The simulated bag is at 100% capacity and John has reached the destination.";
    message = [
      title, detail, "",
      "Market: " + symbol,
      "Chart timeframe: " + (timeframe || "—"),
      "Journey: " + direction,
      "Bag occupancy: " + Math.min(100, occupancy / capacity * 100).toFixed(1) + "%",
      "",
      "Educational simulation alert only — not a trading instruction."
    ].join("\n");
  }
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
