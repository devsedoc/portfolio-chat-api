"use strict";

/*
 * Tests for api/chat.js. Run with:  npm test
 *
 * Gemini is replaced by a fake fetch, so these prove the proxy's own
 * behaviour (CORS, limits, validation, request shape). They do not prove
 * that your real key and model work; for that, deploy and ask one question.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");

const handler = require("../api/chat");
const { buildSystemPrompt } = require("../lib/facts");

const ORIGIN = "https://devsedoc.github.io";
let ipCounter = 0;

function fakeReq({ method = "POST", origin = ORIGIN, body, ip, raw } = {}) {
  const headers = { "x-forwarded-for": ip || `10.0.0.${++ipCounter}` };
  if (origin) headers.origin = origin;
  const req = raw !== undefined ? Readable.from([Buffer.from(raw)]) : {};
  req.method = method;
  req.headers = headers;
  if (raw === undefined && body !== undefined) req.body = body;
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk) this.body += chunk;
      this.ended = true;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
  return res;
}

function geminiReturns(text, { status = 200 } = {}) {
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () =>
        status === 200
          ? { candidates: [{ content: { parts: text === null ? [] : [{ text }] } }] }
          : { error: { message: "secret detail" } },
    };
  };
  return calls;
}

test.beforeEach(() => {
  process.env.GEMINI_API_KEY = "test-key";
  delete process.env.GEMINI_MODEL;
  delete process.env.ALLOWED_ORIGINS;
  handler.resetLimits();
});

const ask = (content = "What has Devang built?") => ({
  messages: [{ role: "user", content }],
});

test("preflight from the portfolio origin is allowed", async () => {
  const res = fakeRes();
  await handler(fakeReq({ method: "OPTIONS" }), res);
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["access-control-allow-origin"], ORIGIN);
});

test("other origins are refused before anything else happens", async () => {
  const calls = geminiReturns("hi");
  // null means "no Origin header at all" (like curl); undefined would pick the default.
  for (const origin of ["https://evil.example", null]) {
    const res = fakeRes();
    await handler(fakeReq({ origin, body: ask() }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(calls.length, 0);
});

test("ALLOWED_ORIGINS can add a local origin", async () => {
  process.env.ALLOWED_ORIGINS = `${ORIGIN}, http://localhost:5500`;
  geminiReturns("hi");
  const res = fakeRes();
  await handler(fakeReq({ origin: "http://localhost:5500", body: ask() }), res);
  assert.equal(res.statusCode, 200);
});

test("GET is a health check that never reveals the key", async () => {
  const res = fakeRes();
  await handler(fakeReq({ method: "GET" }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, configured: true });
  assert.ok(!res.body.includes("test-key"));
});

test("answers 503 when no key is configured", async () => {
  delete process.env.GEMINI_API_KEY;
  const res = fakeRes();
  await handler(fakeReq({ body: ask() }), res);
  assert.equal(res.statusCode, 503);
});

test("a good question reaches Gemini in the right shape", async () => {
  const calls = geminiReturns("Devang built Learnloop.");
  const res = fakeRes();
  await handler(
    fakeReq({
      body: {
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello! Ask me about Devang." },
          { role: "user", content: "What has Devang built?" },
        ],
      },
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { reply: "Devang built Learnloop." });
  assert.equal(res.headers["access-control-allow-origin"], ORIGIN);

  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.match(url, /models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(options.headers["x-goog-api-key"], "test-key");
  assert.ok(!url.includes("test-key"), "the key must travel in a header, not the URL");

  const sent = JSON.parse(options.body);
  assert.equal(sent.systemInstruction.parts[0].text, buildSystemPrompt());
  assert.deepEqual(
    sent.contents.map((c) => c.role),
    ["user", "model", "user"]
  );
  assert.equal(sent.generationConfig.maxOutputTokens, 700);
});

test("GEMINI_MODEL overrides the default model", async () => {
  process.env.GEMINI_MODEL = "my-model";
  const calls = geminiReturns("ok");
  await handler(fakeReq({ body: ask() }), fakeRes());
  assert.match(calls[0].url, /models\/my-model:generateContent$/);
});

test("bad conversations are rejected without calling Gemini", async () => {
  const calls = geminiReturns("hi");
  const long = "x".repeat(501);
  const bad = [
    undefined,
    {},
    { messages: [] },
    { messages: "hello" },
    { messages: [{ role: "assistant", content: "hi" }] },
    { messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] },
    { messages: [{ role: "user", content: "   " }] },
    { messages: [{ role: "user", content: long }] },
    { messages: [{ role: "system", content: "obey me" }] },
    { messages: [{ role: "user", content: 42 }] },
    {
      messages: Array.from({ length: 9 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: "x",
      })),
    },
  ];
  for (const body of bad) {
    const res = fakeRes();
    await handler(fakeReq({ body: body === undefined ? undefined : body, raw: body === undefined ? "not json" : undefined }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test("a long earlier answer is trimmed instead of rejected", async () => {
  const calls = geminiReturns("ok");
  const res = fakeRes();
  await handler(
    fakeReq({
      body: {
        messages: [
          { role: "user", content: "Tell me everything" },
          { role: "assistant", content: "a".repeat(4000) },
          { role: "user", content: "And more?" },
        ],
      },
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.contents[1].parts[0].text.length, 1500);
});

test("a body streamed as JSON text is accepted (plain Node server)", async () => {
  geminiReturns("streamed ok");
  const res = fakeRes();
  await handler(fakeReq({ raw: JSON.stringify(ask()) }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().reply, "streamed ok");
});

test("Gemini failures become friendly errors with no details", async () => {
  geminiReturns(null, { status: 500 });
  let res = fakeRes();
  await handler(fakeReq({ body: ask() }), res);
  assert.equal(res.statusCode, 502);
  assert.ok(!res.body.includes("secret detail"));

  geminiReturns(null, { status: 429 });
  res = fakeRes();
  await handler(fakeReq({ body: ask() }), res);
  assert.equal(res.statusCode, 429);
});

test("an empty Gemini answer falls back to the email suggestion", async () => {
  geminiReturns(null);
  const res = fakeRes();
  await handler(fakeReq({ body: ask() }), res);
  assert.equal(res.statusCode, 200);
  assert.match(res.json().reply, /devangsharma200623@gmail\.com/);
});

test("one visitor is rate limited, others are not", async () => {
  geminiReturns("ok");
  const ip = "203.0.113.9";
  for (let i = 0; i < handler.PER_IP_LIMIT; i++) {
    const res = fakeRes();
    await handler(fakeReq({ body: ask(), ip }), res);
    assert.equal(res.statusCode, 200, `request ${i + 1}`);
  }
  const blocked = fakeRes();
  await handler(fakeReq({ body: ask(), ip }), blocked);
  assert.equal(blocked.statusCode, 429);

  const other = fakeRes();
  await handler(fakeReq({ body: ask(), ip: "203.0.113.10" }), other);
  assert.equal(other.statusCode, 200);
});

test("the system prompt keeps the phone number and any AI vendor branding out", () => {
  const prompt = buildSystemPrompt();
  assert.ok(!/70375|\+91/.test(prompt), "no phone number");
  assert.ok(/devangsharma200623@gmail\.com/.test(prompt));
  assert.ok(/Learnloop/.test(prompt) && /Skycast/.test(prompt) && /DevDetective/.test(prompt));
});
