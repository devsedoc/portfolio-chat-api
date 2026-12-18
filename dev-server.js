"use strict";

/*
 * Runs the chat function on your own computer, for testing.
 *
 *   1. Copy .env.example to .env and put your Gemini key in it.
 *   2. npm run dev
 *   3. Open http://localhost:8787/api/chat  (shows { ok: true, configured: true })
 *
 * To call it from a page served on http://localhost:5500, add that address to
 * ALLOWED_ORIGINS in .env.
 */

const http = require("node:http");
const handler = require("./api/chat");

const PORT = Number(process.env.PORT) || 8787;

http
  .createServer((req, res) => {
    if (req.url.split("?")[0] === "/api/chat") return handler(req, res);
    res.statusCode = 404;
    res.end("Not found");
  })
  .listen(PORT, () => console.log(`Chat API on http://localhost:${PORT}/api/chat`));
