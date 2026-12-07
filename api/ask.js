// Serverless function for the "Ask my CV" agent.
// Your Anthropic API key stays here on the server (env var ANTHROPIC_API_KEY) and is never sent to visitors.
// The CV knowledge and rules live in _system.js, so visitors can't swap in their own prompt.

const SYSTEM = require("./_system.js");

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const MAX_TURNS = 10;          // conversation turns kept
const MAX_CHARS = 1200;        // per visitor message
const RATE_LIMIT = 20;         // questions per visitor per hour (best effort, per server instance)
const hits = new Map();

function limited(ip) {
  const now = Date.now(), hour = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hour);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.statusCode = 405; return res.end("Use POST"); }
  if (!process.env.ANTHROPIC_API_KEY) { res.statusCode = 500; return res.end("The site owner hasn't set ANTHROPIC_API_KEY yet."); }

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (limited(ip)) { res.statusCode = 429; return res.end("Too many questions in the last hour. Please try again later."); }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const raw = Array.isArray(body && body.messages) ? body.messages : [];
  let messages = raw
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }))
    .slice(-MAX_TURNS);
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== "user") {
    res.statusCode = 400; return res.end("Send a question.");
  }

  let upstream;
  try {
    upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({ model: MODEL, max_tokens: 700,
        // Prompt caching: the CV text is identical on every question, so repeat questions cost much less.
        system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
        messages, stream: true })
    });
  } catch (e) {
    res.statusCode = 502; return res.end("Couldn't reach the AI service.");
  }
  if (!upstream.ok || !upstream.body) {
    res.statusCode = upstream.status === 429 ? 429 : 502;
    return res.end("The AI service is busy. Please try again in a moment.");
  }

  // Stream plain text back to the page as it arrives.
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const reader = upstream.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim());
          if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") res.write(ev.delta.text);
        } catch { /* ignore keep-alives */ }
      }
    }
  } finally {
    res.end();
  }
};
