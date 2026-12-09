// Server-side access only. Never move these credentials into index.html.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const MODEL_VERSION = "john-v2";
const SYMBOL_RE = /^[A-Z0-9]{2,20}$/;
const TIMEFRAMES = new Set(["1m","3m","5m","15m","30m","1h","2h","4h","6h","8h","12h","1d","3d","1w","1M"]);

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
function validKey(symbol, timeframe) {
  return typeof symbol === "string" && SYMBOL_RE.test(symbol) &&
    typeof timeframe === "string" && TIMEFRAMES.has(timeframe);
}
async function db(path, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      Prefer: options.method === "POST" ? "resolution=merge-duplicates,return=minimal" : "return=representation",
      ...(options.headers || {})
    }
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Supabase HTTP ${response.status}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : null;
}

module.exports = async (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_KEY) return send(res, 503, { error: "Server database credentials are not configured." });
  if (req.method === "GET") {
    const symbol = String(req.query.symbol || "").toUpperCase();
    const timeframe = String(req.query.timeframe || "");
    if (!SYMBOL_RE.test(symbol)) return send(res, 400, { error: "Valid symbol is required." });
    try {
      if (req.query.all === "1") {
        const allRows = await db(`john_timeframe_states?select=symbol,timeframe,model_version,state,replay_status,replay_source,replay_from,replay_to,replay_cursor,candles_processed,last_market_event_at,last_saved_at&symbol=eq.${encodeURIComponent(symbol)}&model_version=eq.${MODEL_VERSION}&limit=15`);
        return send(res, 200, { symbol, states: allRows || [] });
      }
      if (!validKey(symbol, timeframe)) return send(res, 400, { error: "Valid symbol and timeframe are required." });
      let rows = await db(`john_timeframe_states?select=symbol,timeframe,model_version,state,replay_status,replay_source,replay_from,replay_to,replay_cursor,candles_processed,last_market_event_at,last_saved_at&symbol=eq.${encodeURIComponent(symbol)}&timeframe=eq.${encodeURIComponent(timeframe)}&model_version=eq.${MODEL_VERSION}&limit=1`);
      if (!rows[0]) {
        await db("john_timeframe_states?on_conflict=symbol,timeframe,model_version", {
          method: "POST",
          body: JSON.stringify({
            symbol, timeframe, model_version: MODEL_VERSION,
            state: {}, replay_status: "not_started", replay_source: "live_only",
            candles_processed: 0, last_market_event_at: null,
            last_saved_at: new Date().toISOString(), updated_at: new Date().toISOString()
          })
        });
        rows = await db(`john_timeframe_states?select=symbol,timeframe,model_version,state,replay_status,replay_source,replay_from,replay_to,replay_cursor,candles_processed,last_market_event_at,last_saved_at&symbol=eq.${encodeURIComponent(symbol)}&timeframe=eq.${encodeURIComponent(timeframe)}&model_version=eq.${MODEL_VERSION}&limit=1`);
      }
      return send(res, 200, { state: rows[0] || null });
    } catch (error) {
      return send(res, 502, { error: "Could not read saved John state.", detail: error.message });
    }
  }
  if (req.method === "POST") {
    const expected = process.env.JOHN_WRITE_TOKEN;
    if (!expected || req.headers["x-john-write-token"] !== expected) return send(res, 401, { error: "Unauthorized." });
    const body = req.body || {};
    const symbol = String(body.symbol || "").toUpperCase();
    const timeframe = String(body.timeframe || "");
    if (!validKey(symbol, timeframe) || !body.state || typeof body.state !== "object" || Array.isArray(body.state)) {
      return send(res, 400, { error: "Invalid state payload." });
    }
    try {
      await db("john_timeframe_states?on_conflict=symbol,timeframe,model_version", {
        method: "POST",
        body: JSON.stringify({
          symbol, timeframe, model_version: MODEL_VERSION, state: body.state,
          replay_status: body.replay_status || "not_started",
          replay_source: body.replay_source || "live_only",
          candles_processed: Number.isFinite(body.candles_processed) ? Math.max(0, Math.floor(body.candles_processed)) : 0,
          last_market_event_at: body.last_market_event_at || null,
          last_saved_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
      });
      return send(res, 200, { saved: true });
    } catch (error) {
      return send(res, 502, { error: "Could not save John state.", detail: error.message });
    }
  }
  res.setHeader("Allow", "GET, POST");
  return send(res, 405, { error: "Method not allowed." });
};
