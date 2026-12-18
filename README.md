# portfolio-chat-api

A tiny proxy that lets the chat box on https://devsedoc.github.io talk to Google's Gemini without putting the API key in the website.

Browser (chat.js) -> `POST /api/chat` here -> Gemini. The key lives only in this project's environment variables.

## Files

- `api/chat.js` the function: CORS allowlist, rate limits, input checks, Gemini call
- `lib/facts.js` everything the assistant may say about Devang (edit this to change its knowledge)
- `test/chat.test.js` 14 tests (`npm test`), Gemini is faked
- `dev-server.js` run it locally (`npm run dev`)

## Deploy (about 10 minutes, all in your own accounts)

1. Get a key at https://aistudio.google.com/apikey. Use the free tier so Google stops at its limit instead of billing you.
2. Put this folder on GitHub as its own repo, for example `portfolio-chat-api`. It must not go inside the `portfolio` repo, because everything there is public.
3. On https://vercel.com/new import that repo. Framework preset: Other. Leave build settings empty.
4. In Project Settings -> Environment Variables add:
   - `GEMINI_API_KEY` = your key (you type it, nobody else should)
   - `ALLOWED_ORIGINS` = `https://devsedoc.github.io`
5. Deploy (or Redeploy after adding the variables).
6. Check it: open `https://YOUR-PROJECT.vercel.app/api/chat` in a browser. A 403 "Origin not allowed" is correct here, because browsers visiting directly send no Origin. To test from the site, see the next section.
7. In the portfolio's `chat.js` set `var ENDPOINT = "https://YOUR-PROJECT.vercel.app/api/chat";`, commit and push. The "Ask my AI" button then appears.

## Test on your computer first (optional)

```
copy .env.example .env      (then put your key in .env, add http://localhost:5500 to ALLOWED_ORIGINS)
npm run dev
```

Set `ENDPOINT` to `http://localhost:8787/api/chat` in a local copy of the site.

## Things to know

- Rate limits are kept in memory per server instance, so they slow abuse down but are not a hard cap. Your Gemini key's free-tier quota is the real cap.
- The server never logs what visitors type.
- If the key leaks, delete it at aistudio.google.com and add a new one in Vercel.
- Tests use a fake Gemini. They prove the proxy's behaviour, not that your key and model name work; step 6/7 is the real test.
