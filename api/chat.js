"use strict";

/*
 * POST /api/chat
 *
 * A small proxy between the portfolio's chat widget and the Gemini API.
 * The Gemini key lives only here (as the GEMINI_API_KEY environment
 * variable), never in the website's code.
 *
 * Request body:  { "messages": [ { "role": "user", "content": "..." }, ... ] }
 *                roles must alternate user, assistant, user ... and end on user
 * Response body: { "reply": "..." }   or   { "error": "..." }
 *
 * What it does, in order:
 *   1. CORS: only the portfolio's own origin may call it.
 *   2. Rate limit per visitor (IP), and a cap on the whole instance.
 *   3. Validates the conversation (size, roles) because the browser can
 *      send anything.
 *   4. Adds the system prompt from lib/facts.js and calls Gemini.
 *
 * It never logs what visitors type.
 */

const { buildSystemPrompt } = require("../lib/facts");

// Same default model as the Learnloop server; override with GEMINI_MODEL.
const MODEL_DEFAULT = "gemini-3.5-flash-lite";

const MAX_MESSAGES = 8; // whole conversation sent per request
const MAX_USER_CHARS = 500;
const MAX_ASSISTANT_CHARS = 1500;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_OUTPUT_TOKENS = 700;
const GEMINI_TIMEOUT_MS = 20000;

// Rate limits. Counters live in memory, so they are per serverless instance
// and reset when it restarts. They slow abuse down; they are not a hard wall.
// The real spending cap is your Gemini key's own quota (use a free-tier key).
const PER_IP_LIMIT = 12;
const PER_IP_WINDOW_MS = 10 * 60 * 1000;
const INSTANCE_LIMIT = 300;
const INSTANCE_WINDOW_MS = 60 * 60 * 1000;

const hits = new Map(); // ip -> [timestamps]
let instanceHits = [];

function allowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || "https://devsedoc.github.io";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function setHeaders(res, origin) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}

function send(res, status, body) {
  res.statusCode = status;
  if (body === undefined) return res.end();
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "");
  return forwarded.split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

// Returns true if this request is over a limit.
function overLimit(ip, now) {
  instanceHits = instanceHits.filter((t) => now - t < INSTANCE_WINDOW_MS);
  if (instanceHits.length >= INSTANCE_LIMIT) return true;

  const recent = (hits.get(ip) || []).filter((t) => now - t < PER_IP_WINDOW_MS);
  if (recent.length >= PER_IP_LIMIT) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  instanceHits.push(now);

  // Keep the map from growing forever.
  if (hits.size > 5000) {
    for (const [key, list] of hits) {
      if (!list.some((t) => now - t < PER_IP_WINDOW_MS)) hits.delete(key);
    }
  }
  return false;
}

// Vercel parses JSON bodies for us; a plain Node server does not.
async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") return JSON.parse(req.body);
    return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Checks the conversation the browser sent. Returns the Gemini "contents"
// array, or a string describing what is wrong.
function toContents(body) {
  const messages = body && body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return "Send at least one message.";
  }
  if (messages.length > MAX_MESSAGES) return "That conversation is too long.";

  const contents = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const expected = i % 2 === 0 ? "user" : "assistant";
    if (!m || m.role !== expected || typeof m.content !== "string") {
      return "Messages must alternate between user and assistant.";
    }
    // Drop control characters, keep normal text and newlines.
    const text = m.content.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
    if (!text) return "Messages cannot be empty.";
    if (m.role === "user" && text.length > MAX_USER_CHARS) {
      return `Keep each question under ${MAX_USER_CHARS} characters.`;
    }
    // Earlier answers are only context, so a long one is trimmed, not rejected.
    const kept = m.role === "assistant" ? text.slice(0, MAX_ASSISTANT_CHARS) : text;
    contents.push({
      role: m.role === "user" ? "user" : "model",
      parts: [{ text: kept }],
    });
  }
  if (messages[messages.length - 1].role !== "user") {
    return "The last message must be from the user.";
  }
  return contents;
}

async function askGemini(contents) {
  const model = process.env.GEMINI_MODEL || MODEL_DEFAULT;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystemPrompt() }] },
      contents,
      generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.3 },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Status only. The body can echo parts of the request.
    console.error(`Gemini error ${response.status}`);
    const err = new Error("gemini");
    err.status = response.status;
    throw err;
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || "").join("").trim();
}

const FALLBACK_REPLY =
  "I couldn't come up with an answer to that. Try asking another way, or email Devang at devangsharma200623@gmail.com.";

async function handler(req, res) {
  const origin = req.headers.origin;
  const allowed = origin && allowedOrigins().includes(origin);

  if (req.method === "OPTIONS") {
    if (!allowed) {
      setHeaders(res, null);
      return send(res, 403, { error: "Origin not allowed." });
    }
    setHeaders(res, origin);
    return send(res, 204);
  }

  if (!allowed) {
    setHeaders(res, null);
    return send(res, 403, { error: "Origin not allowed." });
  }
  setHeaders(res, origin);

  // Health check, handy after deploying: open /api/chat in a browser tab.
  if (req.method === "GET") {
    return send(res, 200, { ok: true, configured: Boolean(process.env.GEMINI_API_KEY) });
  }
  if (req.method !== "POST") {
    return send(res, 405, { error: "Use POST." });
  }
  if (!process.env.GEMINI_API_KEY) {
    return send(res, 503, { error: "The assistant is not set up yet." });
  }
  if (overLimit(clientIp(req), Date.now())) {
    return send(res, 429, {
      error: "You've asked a lot in a short time. Please try again in a few minutes.",
    });
  }

  let body;
  try {
    body = await readJson(req);
  } catch {
    return send(res, 400, { error: "That request could not be read." });
  }

  const contents = toContents(body);
  if (typeof contents === "string") {
    return send(res, 400, { error: contents });
  }

  try {
    const reply = await askGemini(contents);
    return send(res, 200, { reply: reply || FALLBACK_REPLY });
  } catch (error) {
    if (error.status === 429) {
      return send(res, 429, {
        error: "The assistant is busy right now. Please try again in a minute.",
      });
    }
    return send(res, 502, { error: "The assistant could not answer. Please try again." });
  }
}

// Tests reset the in-memory counters between cases.
function resetLimits() {
  hits.clear();
  instanceHits = [];
}

module.exports = handler;
module.exports.resetLimits = resetLimits;
module.exports.PER_IP_LIMIT = PER_IP_LIMIT;
