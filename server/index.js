require("dotenv").config();
const express = require("express");
const session = require("express-session");
const { google } = require("googleapis");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const iconv = require("iconv-lite");
const archiver = require("archiver");
const store = require("./db");
const imap = require("./imap");
const graph = require("./msgraph");

// MAILMIND_SECRET is injected by main.js as a per-machine randomly generated value.
// When running as an NSSM service (no main.js), fall back to SESSION_SECRET from .env.
const _secret = process.env.MAILMIND_SECRET || process.env.SESSION_SECRET;
if (!_secret || _secret.length < 16) {
  console.error("FATAL: No valid secret found. Set SESSION_SECRET in .env (≥16 chars).");
  process.exit(1);
}
// Normalise so both env vars are set — db.js reads MAILMIND_SECRET || SESSION_SECRET
process.env.MAILMIND_SECRET = _secret;
process.env.SESSION_SECRET  = _secret;

const app = express();
// 25mb: AI analysis sends full thread HTML, and compose/reply send base64 attachments.
// Default 100kb caused 413 errors (returned as HTML → "Unexpected token '<'" in frontend).
// Desktop app: only answer requests addressed to this computer. A web page whose
// domain is re-pointed at 127.0.0.1 ("DNS rebinding") would otherwise be treated
// as Mailmind itself and could read and send mail.
if (process.env.MAILMIND_DESKTOP === "1") {
  app.use((req, res, next) => {
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || "")) return next();
    res.status(403).send("Forbidden");
  });
}
app.use(express.json({ limit: "25mb" }));
// Anything that changes something must come from Mailmind's own page. Email bodies
// load images and links from this same address, so a message containing e.g.
// <img src="/auth/logout"> must not be able to act on the user's behalf. Only
// script can set a custom header, and the email frame runs no script.
app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
  if (req.path === "/api/telemetry/ping") return next();       // other installs report here
  if (req.get("x-mailmind") === "1") return next();
  res.status(403).json({ error: "Request blocked — please reload Mailmind." });
});
app.use(express.static(path.join(__dirname, "../public")));
app.use(
  session({
    secret: _secret,
    resave: false,
    saveUninitialized: false,
    rolling: true,   // slide the expiry on every request — stays logged in while active
    cookie: { secure: false, maxAge: 30 * 24 * 60 * 60 * 1000 },  // 30 days
  })
);

// ── AI Engine v2 ──────────────────────────────────────────────────────────────
const DEFAULT_PROVIDER = "groq";
const DEFAULT_MODEL    = "openai/gpt-oss-120b";

// Per-provider fallback model — prevents sending e.g. a Groq model name to Gemini.
const PROVIDER_DEFAULT_MODEL = {
  groq:      "openai/gpt-oss-120b",
  openai:    "gpt-6-luna",
  anthropic: "claude-opus-5-5",
  gemini:    "gemini-3.6-flash",
  mistral:   "mistral-large-latest",
};
// Models the providers have shut down. A saved setting (DB or browser) pointing at one
// would fail every AI call, so it silently moves to the provider's current replacement.
const RETIRED_MODEL = /^(llama-3\.[13]-|llama-4-|meta-llama\/llama-4-|mixtral-8x7b-32768$|gemma2-9b-it$|o1(-mini)?$|o4-mini$|gpt-3\.5-turbo|gpt-4-turbo|claude-3-|gemini-1\.5-|gemini-2\.0-|open-mistral-7b$|open-mixtral-)/i;
const RETIRED_REPLACEMENT = { "llama-3.1-8b-instant": "openai/gpt-oss-20b", "gemma2-9b-it": "openai/gpt-oss-20b" };
// Resolve a model that is valid for the given provider. If the supplied model is
// empty, retired, OR looks like it belongs to a different provider, use the provider default.
function resolveModel(provider, model) {
  const p = (provider || DEFAULT_PROVIDER).toLowerCase();
  const fallback = PROVIDER_DEFAULT_MODEL[p] || DEFAULT_MODEL;
  const m = (model && model.trim()) || "";
  if (!m) return fallback;
  if (RETIRED_MODEL.test(m)) return RETIRED_REPLACEMENT[m] || fallback;
  // Detect obvious cross-provider mismatches (e.g. "llama-..." sent to gemini)
  const looksLike = {
    gemini:    /^gemini|^models\//i,
    anthropic: /^claude/i,
    openai:    /^(gpt|o[0-9]|chatgpt)/i,
    groq:      /llama|mixtral|gemma|qwen|deepseek|kimi|moonshot|gpt-oss|minimax|muse/i,
    mistral:   /mistral|mixtral|ministral|codestral|magistral/i,
  };
  const pat = looksLike[p];
  // If we have a pattern for this provider and the model clearly doesn't match
  // ANY known provider family except a different one, fall back.
  if (pat && !pat.test(m)) {
    // Does it match some OTHER provider's family? If so it's a mismatch → fallback.
    const belongsElsewhere = Object.entries(looksLike)
      .some(([prov, rx]) => prov !== p && rx.test(m));
    if (belongsElsewhere) return fallback;
  }
  return m;
}

// ── Per-provider request shape for thinking models ────────────────────────────
// Newer models think before answering and reject the old sampling knobs, so each
// helper returns the body fields that model accepts. Thinking spends output budget,
// so callers give these models more max tokens than the answer itself needs.

// Claude Opus 4.7+ and every 5.x / Fable model reject temperature (400) — steer with
// effort instead. The 5.x line also opts into the server-side refusal fallback.
const _CLAUDE_NO_SAMPLING = /^claude-(fable|mythos|opus-4-[78]|opus-5|sonnet-5|haiku-5)/i;
const _CLAUDE_FALLBACK    = /^claude-(fable-5-1|opus-5|sonnet-5-5)/i;
function _anthropicGen(model, temperature) {
  if (!_CLAUDE_NO_SAMPLING.test(model)) return { temperature };
  return { output_config: { effort: "low" }, ...(_CLAUDE_FALLBACK.test(model) ? { fallbacks: "default" } : {}) };
}
function _anthropicHeaders(model, apiKey, body) {
  const betas = ["prompt-caching-2024-07-31"];
  if (_CLAUDE_FALLBACK.test(model)) betas.push("server-side-fallback-2026-07-01");
  return { "Content-Type": "application/json", "x-api-key": apiKey,
    "anthropic-version": "2023-06-01", "anthropic-beta": betas.join(","),
    "Content-Length": Buffer.byteLength(body) };
}
// Thinking models put a `thinking` block first, so content[0] is not the answer —
// join every text block instead. A refusal with no text surfaces as an error.
function _anthropicText(p) {
  const text = (p.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  if (!text && p.stop_reason === "refusal") throw Object.assign(new Error("Claude declined to answer this request."), { passThrough: true });
  return text;
}

// Gemini 3.x / 4 always think; thinkingBudget:0 only switches thinking off on 2.5.
function _geminiGen(model, temperature) {
  return /^gemini-[12]\./i.test(model)
    ? { temperature, thinkingConfig: { thinkingBudget: 0 } }
    : { thinkingConfig: { thinkingLevel: "low" } };
}

// Shared system prompt — Anthropic caches this block; others receive it as system role.
const _SYSTEM_BASE =
`You are Mailmind AI — a senior email intelligence assistant embedded in a professional email client.

Core rules:
• The LAST message in the thread is what requires attention and response
• You are always assisting the RECIPIENT of the thread, not the sender
• Extract only concrete, verifiable information — no speculation
• Action items must be specific tasks the user needs to complete
• Priority score: 85-100 urgent/time-sensitive · 65-84 action required · 40-64 normal · <40 FYI

When drafting replies:
• Write FROM the user (recipient) TO the sender of the last message
• NEVER echo or restate what the sender already said — every sentence must add value
• NEVER open with filler phrases ("Thank you for your email", "Hope this finds you well", "I hope you are doing well")
• Respond to the actual purpose of the message: answer questions, confirm actions, acknowledge updates meaningfully
• Match the requested tone; write a complete, well-structured reply — typically 3–6 sentences for simple messages, multiple paragraphs for complex ones`;

// Used for JSON analysis calls — requires strict JSON output
const SYSTEM_PROMPT = _SYSTEM_BASE + `\n• Output strict JSON only — no markdown fences, no explanations outside JSON`;

// Used for streaming text reply calls — must return plain text, NOT JSON
const STREAM_SYSTEM_PROMPT = _SYSTEM_BASE + `\n• Return ONLY plain email body text — absolutely no JSON, no curly braces, no field names, no markdown, no code blocks`;

// Used for inbox-wide bulk categorization — a much lighter task than thread
// analysis, so it gets its own small, cheap system prompt rather than _SYSTEM_BASE.
const BATCH_CLASSIFY_SYSTEM =
`You are a fast email triage classifier. For each email (id, sender, subject, snippet, and boolean hints) assign TWO independent labels.

CATEGORY (what the email is about) — exactly one of:
"work", "financial", "shopping", "promotional", "spam".
Use "work" for anything that doesn't clearly fit the other four — professional correspondence, personal messages, government/security notices, and anything ambiguous all default to "work".
"financial" covers bank and card alerts (UPI debits, balance updates, statements), invoices, investments, and shareholder mail (dividends, results, e-voting, demat).
"promotional" covers marketing, offers, newsletters, job alerts, and social-network digests. An unsolicited sales pitch from a vendor the user has no existing relationship with is "promotional"; one that continues a real business conversation is "work".

ACTION (what the user must do) — exactly one of:
"needaction" (they must reply or do something), "schedule" (a meeting, invite, appointment, or deadline), "pending" (the user already responded or it is in transit — the ball is in someone else's court), "conversations" (human back-and-forth with no explicit ask), "readonly" (nothing to do — receipts, newsletters, notifications).

The two labels are INDEPENDENT — a financial email can be needaction, a work email can be readonly. Do not correlate them.

The boolean hints are GROUND TRUTH and outrank the text: bulk=true → readonly; sent=true → pending; cal=true → schedule; direct=true means it was addressed to the user (not merely CC'd); n is the number of messages in the thread.

If you cannot tell the action, use "readonly" ONLY when the email plainly requires nothing; otherwise use "conversations". Never default to readonly for a message that might need a reply.

Output strict JSON only — no markdown fences, no explanations outside JSON.`;

// ── Route table (used by analysis, streaming, quick-replies) ──────────────────
const OPENAI_HOSTS = {
  openai:  { hostname: "api.openai.com",   path: "/v1/chat/completions"        },
  mistral: { hostname: "api.mistral.ai",   path: "/v1/chat/completions"        },
  groq:    { hostname: "api.groq.com",     path: "/openai/v1/chat/completions" },
};
function resolveKey(p, supplied) {
  const envMap = { openai: "OPENAI_API_KEY", mistral: "MISTRAL_API_KEY", groq: "GROQ_API_KEY",
                   anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY" };
  // Priority: key supplied with the request → key saved in the DB (Settings) → .env fallback.
  let stored;
  try { stored = store.getAISettings().keys[p]; } catch { stored = null; }
  const key = (supplied && supplied.trim()) || stored || process.env[envMap[p] || "GROQ_API_KEY"];
  if (!key) throw new Error(`${p} API key not set — add it in Settings → AI Features`);
  return key;
}

// Format thread messages as structured named-speaker context for AI
function formatThreadContext(messages) {
  if (!messages || !messages.length) return "(empty thread)";
  const n = messages.length;
  return messages.map((m, i) => {
    const from    = m.from || "Unknown";
    const to      = m.to   ? `To: ${m.to}\n` : "";
    const dateStr = m.date ? new Date(m.date).toLocaleDateString("en-GB", { day:"numeric", month:"short", year:"2-digit", hour:"2-digit", minute:"2-digit" }) : "";
    const subj    = (i === 0 && m.subject) ? `Subject: ${m.subject}\n` : "";
    const body    = ((m.body || "").trim() || htmlToText(m.html || "")).trim().slice(0, 3000);
    const label   = i === n - 1 ? `[MESSAGE ${i+1}/${n} — REPLY TO THIS ONE]` : `[MESSAGE ${i+1}/${n}]`;
    return `${label}\nFrom: ${from}${dateStr ? `  ·  ${dateStr}` : ""}\n${to}${subj}\n${body}`;
  }).join("\n\n" + "─".repeat(60) + "\n\n");
}

// ── JSON analysis call — native JSON mode per provider ────────────────────────

// Providers (esp. Gemini) briefly reject requests when overloaded ("high demand", 503,
// 429 rate/overloaded). Retry those a couple of times with backoff before giving up.
const AI_TRANSIENT = /high demand|overloaded|unavailable|try again later|503|529|rate.?limit|resource.?exhausted|temporarily/i;
async function withAIRetry(fn) {
  const waits = [1500, 4000];
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= waits.length || !AI_TRANSIENT.test(e.message || "")) throw e;
      console.warn("[ai] transient error, retrying in " + waits[i] + "ms: " + e.message);
      await new Promise(r => setTimeout(r, waits[i]));
    }
  }
}
function callAIText(prompt, opts) { return withAIRetry(() => _callAITextOnce(prompt, opts)); }
function callAnalysis(ctx, opts) { return withAIRetry(() => _callAnalysisOnce(ctx, opts)); }

async function _callAnalysisOnce(threadContext, { provider, model, apiKey, tone }) {
  const p  = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m  = resolveModel(p, model);
  const t  = tone || "professional";
  const schema = `{
  "summary":   "2-3 sentence overview of the conversation and current state",
  "sentiment": "urgent|requires-action|positive|negative|neutral|fyi",
  "score":     <integer 0-100>,
  "level":     "high|medium|low",
  "tags":      ["tag1","tag2"],
  "actions":   ["specific action the user must take"],
  "entities":  [{"t":"Person|Date|Amount|Topic|Client","v":"value"}],
  "reply":     "complete ready-to-send ${t} reply FROM the user (recipient) TO the sender of the last message — do NOT echo what was said, do NOT open with filler phrases, directly address the purpose of the message, end with a natural sign-off"
}`;
  const userContent = `Analyze this email thread and return ONLY valid JSON matching the schema below.\n\nTHREAD:\n${threadContext}\n\nSCHEMA:\n${schema}`;

  if (p === "anthropic") return _anthropicJson(userContent, { apiKey: resolveKey(p, apiKey), model: m });
  if (p === "gemini")    return _geminiJson(userContent,    { apiKey: resolveKey(p, apiKey), model: m });
  const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
  return _openAIJson(userContent, { ...h, key: resolveKey(p, apiKey), model: m });
}

// ── Batch inbox-wide classification — one call assigns BOTH labels to many emails ──
// items: [{id, sender, subject, snippet, bulk, direct, sent, cal, n}].
// Returns [{id, category, action}] — action is null if the model omits or garbles it.
async function classifyBatch(items, { provider, model, apiKey }) {
  const p = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m = resolveModel(p, model);
  const userContent = `Classify each email below. Return ONLY valid JSON: {"results":[{"id":"<id>","category":"work|financial|shopping|promotional|spam","action":"needaction|schedule|pending|conversations|readonly"}]}\n\nEMAILS:\n` +
    JSON.stringify(items.map(it => ({
      // Use the caller's composite key as the id when present, so two accounts'
      // colliding message ids stay distinct in the prompt and the returned results.
      id: it._key || it.id,
      sender: (it.sender || "").slice(0, 200),
      subject: (it.subject || "").slice(0, 200),
      snippet: (it.snippet || "").slice(0, 300),
      // Boolean signals, not recipient lists — tiny payload, nothing sensitive leaves the box.
      bulk: !!it.bulk, direct: !!it.direct, sent: !!it.sent, cal: !!it.cal, n: it.n | 0,
    })));

  let text;
  if (p === "anthropic") text = await _anthropicJson(userContent, { apiKey: resolveKey(p, apiKey), model: m, system: BATCH_CLASSIFY_SYSTEM });
  else if (p === "gemini") text = await _geminiJson(userContent, { apiKey: resolveKey(p, apiKey), model: m, system: BATCH_CLASSIFY_SYSTEM });
  else { const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq; text = await _openAIJson(userContent, { ...h, key: resolveKey(p, apiKey), model: m, system: BATCH_CLASSIFY_SYSTEM }); }

  const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || text);
  const VALID_CAT = new Set(["work", "financial", "shopping", "promotional", "spam"]);
  const VALID_ACT = new Set(["needaction", "schedule", "pending", "conversations", "readonly"]);
  // Keep a row only if its category validates; attach the action only if IT validates too —
  // a garbage action must never discard an otherwise-good category.
  return (parsed.results || [])
    .filter(r => r && r.id && VALID_CAT.has(r.category))
    .map(r => ({ id: r.id, category: r.category, action: VALID_ACT.has(r.action) ? r.action : null }));
}

// Anthropic: prompt-cached system block + temperature 0.1 (or low effort) for deterministic JSON
function _anthropicJson(userContent, { apiKey, model, system = SYSTEM_PROMPT }) {
  const body = JSON.stringify({
    model, max_tokens: 8192, ..._anthropicGen(model, 0.1),
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: userContent }],
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
      headers: _anthropicHeaders(model, apiKey, body),
    }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
      try { const p = JSON.parse(d); if (p.error) return reject(new Error(p.error.message||JSON.stringify(p.error))); resolve(_anthropicText(p)); }
      catch(e) { reject(e.passThrough ? e : new Error("Anthropic parse: " + d.slice(0,300))); }
    }); });
    req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
  });
}

// OpenAI / Groq / Mistral: system message + json_object response_format
// Reasoning models (o-series, GPT-5/6, Groq's gpt-oss) don't support temperature and take
// max_completion_tokens, which also covers their thinking; o1 also lacks system role + json mode.
function _isReasoning(model) { return /^(o\d|gpt-[5-9])/i.test(model) || /gpt-oss/i.test(model); }
function _isO1(model)        { return /^o1/i.test(model); }
// Sampling fields for one OpenAI-compatible request. GPT-5+/gpt-oss also get low
// reasoning effort so short email tasks don't spend seconds (and budget) thinking.
function _oaGen(model, temperature, maxTokens) {
  // Groq's Qwen writes <think>…</think> into the reply by default — switch thinking off.
  if (/^qwen\//i.test(model)) return { temperature, max_tokens: maxTokens, reasoning_effort: "none" };
  if (!_isReasoning(model)) return { temperature, max_tokens: maxTokens };
  return { max_completion_tokens: Math.max(maxTokens * 4, 4096),
    ...(/^gpt-[5-9]|gpt-oss/i.test(model) ? { reasoning_effort: "low" } : {}) };
}

function _openAIJson(userContent, { hostname, path, key, model, system = SYSTEM_PROMPT }) {
  let bodyObj;
  if (_isReasoning(model)) {
    bodyObj = {
      model, ..._oaGen(model, 0.1, 2048),
      messages: _isO1(model)
        // o1 has no system role — merge prompts into a single user message
        ? [{ role: "user", content: system + "\n\n" + userContent }]
        : [{ role: "system", content: system }, { role: "user", content: userContent }],
      ...(_isO1(model) ? {} : { response_format: { type: "json_object" } }),
    };
  } else {
    bodyObj = {
      model, temperature: 0.1, max_tokens: 2048,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: userContent }],
    };
  }
  const body = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, path, method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}`, "Content-Length": Buffer.byteLength(body) },
    }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
      try { const p = JSON.parse(d); if (p.error) return reject(new Error(p.error.message||JSON.stringify(p.error))); resolve(p.choices?.[0]?.message?.content || ""); }
      catch(e) { reject(new Error("OpenAI parse: " + d.slice(0,300))); }
    }); });
    req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
  });
}

// Gemini: systemInstruction + responseMimeType "application/json"
function _geminiJson(userContent, { apiKey, model, system = SYSTEM_PROMPT }) {
  const body = JSON.stringify({
    contents: [{ parts: [{ text: userContent }] }],
    systemInstruction: { parts: [{ text: system }] },
    generationConfig: {
      responseMimeType: "application/json",
      maxOutputTokens: 8192,        // headroom so thinking never truncates the JSON answer
      ..._geminiGen(model, 0.1),
    },
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "generativelanguage.googleapis.com",
      path: `/v1beta/models/${model}:generateContent?key=${apiKey}`, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
      try {
        const p = JSON.parse(d);
        if (p.error) return reject(new Error(p.error.message||JSON.stringify(p.error)));
        const text = p.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (!text) {
          const fr = p.candidates?.[0]?.finishReason;
          console.error("[gemini] empty text; finishReason=" + fr + " raw=" + d.slice(0,400));
          // MAX_TOKENS with thinking models → all budget spent on reasoning, no answer
          if (fr === "MAX_TOKENS") return reject(new Error("Gemini ran out of output tokens (thinking model). Try again."));
        }
        resolve(text);
      }
      catch(e) { reject(new Error("Gemini parse: " + d.slice(0,300))); }
    }); });
    req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
  });
}

// ── Streaming reply (SSE) ─────────────────────────────────────────────────────
// Writes  data: {"chunk":"text"}\n\n  …  data: {"done":true}\n\n  to expressRes
async function streamReplyToRes(threadContext, { provider, model, apiKey, tone }, expressRes) {
  const p   = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m   = resolveModel(p, model);
  const t   = tone || "professional";
  const msg = `You are drafting an email reply on behalf of the Mailmind user (the RECIPIENT of this thread).

THREAD (chronological — the LAST message is what you must respond to):
${threadContext}

TASK: Write a ${t} reply from the Mailmind user to the sender of the last message.

REQUIREMENTS:
1. First identify what the last message is communicating: a question, a request, an update, a simple acknowledgment, etc.
2. Respond to that purpose directly — do NOT echo or restate what the sender said
3. Do NOT open with filler ("Thank you for your email", "Hope this finds you well", "I received your message", etc.)
4. If the last message is a pure acknowledgment (e.g. "I have received the item"), respond warmly and move the conversation forward — confirm next steps, express satisfaction, or close the loop naturally
5. If it contains a question, answer it clearly and directly
6. If it requests action, confirm what will be done and by when if known
7. Tone: ${t} — let the tone breathe naturally; do not over-formalise
8. Length: 2–4 sentences for simple messages; expand only when genuine detail is needed
9. End with a natural sign-off matching the tone; do NOT include a name (the user's signature is added separately)

Return ONLY the email body text. No subject line. No meta-commentary. No preamble.`;

  expressRes.setHeader("Content-Type",  "text/event-stream");
  expressRes.setHeader("Cache-Control", "no-cache");
  expressRes.setHeader("Connection",    "keep-alive");
  expressRes.flushHeaders();

  // One-shot guard: provider stop-token AND res 'end' both fire done()/error(),
  // so without this the second expressRes.write() is a write-after-end → can crash Node.
  let finished = false;
  const emit  = t   => { if (!finished) expressRes.write(`data: ${JSON.stringify({ chunk: t })}\n\n`); };
  const done  = ()  => { if (finished) return; finished = true; expressRes.write(`data: ${JSON.stringify({ done: true })}\n\n`); expressRes.end(); };
  const error = e   => { if (finished) return; finished = true; expressRes.write(`data: ${JSON.stringify({ error: e })}\n\n`);  expressRes.end(); };

  try {
    if (p === "anthropic") {
      await _streamAnthropic(msg, { apiKey: resolveKey(p, apiKey), model: m }, emit, done, error);
    } else if (p === "gemini") {
      await _streamGemini(msg,    { apiKey: resolveKey(p, apiKey), model: m }, emit, done, error);
    } else {
      const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
      await _streamOpenAI(msg, { ...h, key: resolveKey(p, apiKey), model: m }, emit, done, error);
    }
  } catch(e) { error(e.message); }
}

function _streamOpenAI(userContent, { hostname, path, key, model }, onChunk, onDone, onError) {
  // o1 doesn't support streaming — do a regular fetch and emit the full reply as one chunk
  if (_isO1(model)) {
    const body = JSON.stringify({
      model, max_completion_tokens: 1500,
      messages: [{ role: "user", content: STREAM_SYSTEM_PROMPT + "\n\n" + userContent }],
    });
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname, path, method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}`, "Content-Length": Buffer.byteLength(body) },
      }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
        try { const p = JSON.parse(d); if (p.error) { onError(p.error.message||JSON.stringify(p.error)); return resolve(); } onChunk(p.choices?.[0]?.message?.content || ""); onDone(); resolve(); }
        catch(e) { onError("Parse error"); resolve(); }
      }); });
      req.setTimeout(60000, () => { req.destroy(); onError("o1 timed out after 60s"); });
      req.on("error", e => { onError(e.message); reject(e); }); req.write(body); req.end();
    });
  }
  const body = JSON.stringify({
    model, stream: true,
    messages: [{ role: "system", content: STREAM_SYSTEM_PROMPT }, { role: "user", content: userContent }],
    ..._oaGen(model, 0.65, 1500),
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, path, method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}`, "Content-Length": Buffer.byteLength(body) },
    }, res => {
      // Surface HTTP errors (rate limit 429, auth 401, etc.) instead of silently succeeding with empty output
      if (res.statusCode >= 400) {
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => {
          try {
            const e = JSON.parse(d);
            const msg = e.error?.message || e.message || `HTTP ${res.statusCode}`;
            onError(res.statusCode === 429 ? `Rate limit — try again in a moment (${msg})` : msg);
          } catch { onError(`HTTP ${res.statusCode}`); }
          resolve();
        });
        return;
      }
      let buf = "", gotChunk = false;
      res.on("data", chunk => {
        buf += chunk.toString();
        const lines = buf.split("\n"); buf = lines.pop();
        for (const line of lines) {
          const tr = line.trim();
          if (!tr.startsWith("data: ")) continue;
          const payload = tr.slice(6);
          if (payload === "[DONE]") { onDone(); return resolve(); }
          try {
            const obj = JSON.parse(payload);
            const text = obj.choices?.[0]?.delta?.content;
            if (text) { gotChunk = true; onChunk(text); }
            if (obj.choices?.[0]?.finish_reason === "stop") { onDone(); resolve(); }
          } catch {}
        }
      });
      res.on("end", () => { onDone(); resolve(); });
      res.on("error", e => { onError(e.message); reject(e); });
    });
    req.setTimeout(60000, () => { req.destroy(); onError("Request timed out after 60s"); });
    req.on("error", e => { onError(e.message); reject(e); });
    req.write(body); req.end();
  });
}

function _streamAnthropic(userContent, { apiKey, model }, onChunk, onDone, onError) {
  const body = JSON.stringify({
    model, max_tokens: 8192, ..._anthropicGen(model, 0.65), stream: true,
    system: [{ type: "text", text: STREAM_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: userContent }],
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
      headers: _anthropicHeaders(model, apiKey, body),
    }, res => {
      if (res.statusCode >= 400) {
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => {
          try {
            const e = JSON.parse(d);
            const msg = e.error?.message || `HTTP ${res.statusCode}`;
            onError(res.statusCode === 429 ? `Rate limit — try again in a moment (${msg})` : msg);
          } catch { onError(`HTTP ${res.statusCode}`); }
          resolve();
        });
        return;
      }
      let buf = "";
      res.on("data", chunk => {
        buf += chunk.toString();
        const lines = buf.split("\n"); buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const obj = JSON.parse(line.slice(6));
            if (obj.type === "content_block_delta" && obj.delta?.type === "text_delta") onChunk(obj.delta.text);
            if (obj.type === "message_stop") { onDone(); resolve(); }
          } catch {}
        }
      });
      res.on("end", () => { onDone(); resolve(); });
      res.on("error", e => { onError(e.message); reject(e); });
    });
    req.setTimeout(60000, () => { req.destroy(); onError("Request timed out after 60s"); });
    req.on("error", e => { onError(e.message); reject(e); });
    req.write(body); req.end();
  });
}

function _streamGemini(userContent, { apiKey, model }, onChunk, onDone, onError) {
  const body = JSON.stringify({
    contents: [{ parts: [{ text: userContent }] }],
    systemInstruction: { parts: [{ text: STREAM_SYSTEM_PROMPT }] },
    generationConfig: { maxOutputTokens: 8192, ..._geminiGen(model, 0.65) },
  });
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "generativelanguage.googleapis.com",
      path: `/v1beta/models/${model}:streamGenerateContent?key=${apiKey}&alt=sse`, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, res => {
      if (res.statusCode >= 400) {
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => {
          try {
            const e = JSON.parse(d);
            const msg = e.error?.message || `HTTP ${res.statusCode}`;
            onError(res.statusCode === 429 ? `Rate limit — try again in a moment (${msg})` : msg);
          } catch { onError(`HTTP ${res.statusCode}`); }
          resolve();
        });
        return;
      }
      let buf = "";
      res.on("data", chunk => {
        buf += chunk.toString();
        const lines = buf.split("\n"); buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          try {
            const obj = JSON.parse(line.slice(6));
            const text = obj.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) onChunk(text);
            if (obj.candidates?.[0]?.finishReason === "STOP") { onDone(); resolve(); }
          } catch {}
        }
      });
      res.on("end", () => { onDone(); resolve(); });
      res.on("error", e => { onError(e.message); reject(e); });
    });
    req.setTimeout(60000, () => { req.destroy(); onError("Request timed out after 60s"); });
    req.on("error", e => { onError(e.message); reject(e); });
    req.write(body); req.end();
  });
}

// ── Quick reply chips ─────────────────────────────────────────────────────────
async function getQuickReplies(threadContext, { provider, model, apiKey }) {
  const p = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m = resolveModel(p, model);
  const userContent = `Based on the most recent email in this thread, suggest exactly 3 brief, natural reply options (4-8 words each). These are quick-action chips.\n\nTHREAD:\n${threadContext.slice(0, 3000)}\n\nReturn ONLY JSON: {"chips":["option 1","option 2","option 3"]}`;
  try {
    let text;
    if (p === "anthropic") {
      const b = JSON.stringify({ model:m, max_tokens:2048, ..._anthropicGen(m, 0.5),
        system:[{type:"text",text:"You suggest concise email reply starters.",cache_control:{type:"ephemeral"}}],
        messages:[{role:"user",content:userContent}] });
      text = await new Promise((res,rej) => {
        const req = https.request({ hostname:"api.anthropic.com", path:"/v1/messages", method:"POST",
          headers:_anthropicHeaders(m, resolveKey(p,apiKey), b) },
          r => { let d=""; r.on("data",c=>d+=c); r.on("end",()=>{ try{res(_anthropicText(JSON.parse(d)))}catch{res("")} }); });
        req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
        req.on("error",rej); req.write(b); req.end();
      });
    } else if (p === "gemini") {
      const b = JSON.stringify({ contents:[{parts:[{text:userContent}]}],
        generationConfig:{responseMimeType:"application/json",maxOutputTokens:2048,..._geminiGen(m, 0.5)} });
      text = await new Promise((res,rej) => {
        const req = https.request({ hostname:"generativelanguage.googleapis.com",
          path:`/v1beta/models/${m}:generateContent?key=${resolveKey(p,apiKey)}`, method:"POST",
          headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(b)} },
          r => { let d=""; r.on("data",c=>d+=c); r.on("end",()=>{ try{res(JSON.parse(d).candidates?.[0]?.content?.parts?.[0]?.text||"")}catch{res("")} }); });
        req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
        req.on("error",rej); req.write(b); req.end();
      });
    } else {
      const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
      const b = JSON.stringify({ model:m, ..._oaGen(m, 0.5, 150),
        response_format:{type:"json_object"},
        messages:[{role:"user",content:userContent}] });
      text = await new Promise((res,rej) => {
        const req = https.request({ hostname:h.hostname, path:h.path, method:"POST",
          headers:{"Content-Type":"application/json","Authorization":`Bearer ${resolveKey(p,apiKey)}`,"Content-Length":Buffer.byteLength(b)} },
          r => { let d=""; r.on("data",c=>d+=c); r.on("end",()=>{ try{res(JSON.parse(d).choices?.[0]?.message?.content||"")}catch{res("")} }); });
        req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
        req.on("error",rej); req.write(b); req.end();
      });
    }
    const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || text);
    return (parsed.chips || []).filter(Boolean).slice(0, 3);
  } catch(e) {
    console.error("Quick replies:", e.message);
    return ["Sounds good, thanks!", "I'll look into this", "Can we discuss on a call?"];
  }
}

// Legacy shim — kept so any remaining callers don't break
async function callAI(prompt, { provider, model, apiKey } = {}) {
  const p = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m = resolveModel(p, model);
  if (p === "anthropic") return _anthropicJson(prompt, { apiKey: resolveKey(p, apiKey), model: m });
  if (p === "gemini")    return _geminiJson(prompt,    { apiKey: resolveKey(p, apiKey), model: m });
  const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
  return _openAIJson(prompt, { ...h, key: resolveKey(p, apiKey), model: m });
}

// Plain-text variant — uses STREAM_SYSTEM_PROMPT, no json_object response_format
async function _callAITextOnce(prompt, { provider, model, apiKey } = {}) {
  const p = (provider || DEFAULT_PROVIDER).toLowerCase();
  const m = resolveModel(p, model);
  const key = resolveKey(p, apiKey);

  if (p === "anthropic") {
    const body = JSON.stringify({
      model: m, max_tokens: 8192, ..._anthropicGen(m, 0.7),
      system: [{ type: "text", text: STREAM_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: prompt }],
    });
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
        headers: _anthropicHeaders(m, key, body),
      }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
        try { const parsed = JSON.parse(d); if (parsed.error) return reject(new Error(parsed.error.message)); resolve(_anthropicText(parsed)); }
        catch(e) { reject(e.passThrough ? e : new Error("Anthropic text parse: " + d.slice(0, 300))); }
      }); });
      req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
    });
  }

  if (p === "gemini") {
    const body = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      systemInstruction: { parts: [{ text: STREAM_SYSTEM_PROMPT }] },
      generationConfig: { maxOutputTokens: 8192, ..._geminiGen(m, 0.7) },
    });
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: "generativelanguage.googleapis.com",
        path: `/v1beta/models/${m}:generateContent?key=${key}`, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
        try { const parsed = JSON.parse(d); if (parsed.error) return reject(new Error(parsed.error.message || JSON.stringify(parsed.error))); resolve(parsed.candidates?.[0]?.content?.parts?.[0]?.text || ""); }
        catch(e) { reject(new Error("Gemini text parse: " + d.slice(0, 300))); }
      }); });
      req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
    });
  }

  // OpenAI / Groq / Mistral — plain text, no response_format
  const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
  const bodyObj = {
    model: m, ..._oaGen(m, 0.7, 2048),
    messages: [{ role: "system", content: STREAM_SYSTEM_PROMPT }, { role: "user", content: prompt }],
  };
  const body = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: h.hostname, path: h.path, method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}`, "Content-Length": Buffer.byteLength(body) },
    }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
      try { const parsed = JSON.parse(d); if (parsed.error) return reject(new Error(parsed.error.message || JSON.stringify(parsed.error))); resolve(parsed.choices?.[0]?.message?.content || ""); }
      catch(e) { reject(new Error("OpenAI text parse: " + d.slice(0, 300))); }
    }); });
    req.setTimeout(45000, () => req.destroy(new Error("AI request timed out (45s)")));
    req.on("error", reject); req.write(body); req.end();
  });
}

// ── HTML → readable plain text ────────────────────────────────────────────────
function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<\/(p|div|tr|table|h[1-6]|li)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Extract the bare address out of a "Name <addr@host>" From/To header value
function extractEmail(addr) {
  const m = String(addr || "").match(/<([^>]+)>/);
  return (m ? m[1] : addr || "").trim().toLowerCase();
}

// Split an RFC-822 address list on commas that are NOT inside quotes or angle
// brackets. A naive .split(",") mangles `"Doe, John" <j@x.com>` into two junk
// addresses — which is exactly what the send path used to do.
function splitAddrList(s) {
  const out = [];
  let cur = "", inQuote = false, inAngle = false;
  for (const ch of String(s || "")) {
    if (ch === '"' && !inAngle) { inQuote = !inQuote; cur += ch; continue; }
    if (!inQuote && ch === "<") inAngle = true;
    else if (!inQuote && ch === ">") inAngle = false;
    if (ch === "," && !inQuote && !inAngle) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}

// Pull the display name out of `Name <addr@host>`; "" when there isn't a real one.
function extractName(addr) {
  const s = String(addr || "").trim();
  const m = s.match(/^(.*?)\s*<[^>]+>$/);
  let n = (m ? m[1] : "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!n || n.toLowerCase() === extractEmail(s)) return "";
  return n.slice(0, 120);
}

// The user's own addresses — never suggest someone back to themselves.
const selfEmailSet = () => {
  try { return new Set(store.listAccounts().map(a => (a.email || "").toLowerCase()).filter(Boolean)); }
  catch { return new Set(); }
};

// Record every address in the given header values as a known contact.
// `sent` = the user addressed them (strong signal); `seen` = they merely appeared
// in received mail (weak, tie-break only).
function recordContacts(accountId, headerValues, { sent = 0, seen = 0, ts = Date.now(), self } = {}) {
  const selfKeys = self || selfEmailSet();
  const done = new Set();                       // dedupe within a single message
  for (const hv of headerValues) {
    if (!hv) continue;                          // e.to is absent on IMAP list rows
    for (const raw of splitAddrList(hv)) {
      const email = extractEmail(raw);
      if (!email || email.length > 254) continue;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
      if (selfKeys.has(email) || done.has(email)) continue;
      done.add(email);
      try { store.recordContact(accountId, email, extractName(raw), sent, seen, ts); } catch {}
    }
  }
}

// Record every sender in a fetched list against the sender-relationship table
// and attach each email's known relationship stats + bulk-mail signal.
function enrichWithSenderStats(accountId, emails) {
  const self = selfEmailSet();                  // built once per batch, not per email
  for (const e of emails) {
    const senderEmail = extractEmail(e.sender);
    let firstSight = false;
    try { firstSight = store.recordSenderSeen(accountId, senderEmail, e.id, e._sortTs || Date.now()); } catch {}
    try { e.senderStats = store.getSenderStats(accountId, senderEmail); } catch { e.senderStats = null; }
    // Only harvest contacts the FIRST time we ever see this thread. This function
    // runs on every list poll (background sync is every 5 min); without the gate
    // seen_count would grow without bound and the ranking would degenerate into
    // "whatever happens to be in the inbox right now".
    if (firstSight) {
      try {
        recordContacts(accountId, [e.sender, e.to, e.cc], { seen: 1, ts: e._sortTs || Date.now(), self });
      } catch {}
    }
  }
  return emails;
}

// ── Build a base64url-encoded RFC 822 message (uses nodemailer MailComposer) ──
// Handles plain text, HTML, and file attachments transparently.
const MailComposer = require("nodemailer/lib/mail-composer");
async function buildGmailRaw({ from, to, cc, bcc, subject, body, html, inReplyTo, references, attachments }) {
  const opts = {
    from: from || "",
    to, cc, bcc,
    subject: subject || "(no subject)",
    ...(html ? { html, text: body || "" } : { text: body || "" }),
    headers: {},
    attachments: (attachments || []).map(a => ({
      filename: a.filename,
      contentType: a.contentType || "application/octet-stream",
      content: Buffer.from(a.data, "base64"),
    })),
  };
  if (inReplyTo) opts.headers["In-Reply-To"] = inReplyTo;
  if (references) opts.headers["References"]  = references;
  return new Promise((resolve, reject) => {
    new MailComposer(opts).compile().build((err, buffer) => {
      if (err) return reject(err);
      resolve(buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
    });
  });
}

// ── Microsoft OAuth (MSAL-lite — raw HTTPS, no extra package needed) ──────────
const MS_TENANT_URL = "https://login.microsoftonline.com/common/oauth2/v2.0";
// Graph-based scopes — no Exchange Online licence required
const MS_SCOPES = [
  "https://graph.microsoft.com/Mail.ReadWrite",
  "https://graph.microsoft.com/Mail.Send",
  "https://graph.microsoft.com/User.Read",
  "offline_access", "openid", "email", "profile",
].join(" ");

// POST to Microsoft token endpoint (form-encoded)
function msPost(params) {
  const body = Object.entries(params)
    .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "login.microsoftonline.com",
      path: "/common/oauth2/v2.0/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          if (json.error) return reject(new Error(json.error_description || json.error));
          resolve(json);
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// GET /v1.0/me from Microsoft Graph to find the user's email
function msGetUserEmail(accessToken) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: "graph.microsoft.com",
      path: "/v1.0/me",
      headers: { Authorization: "Bearer " + accessToken },
    }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try { const j = JSON.parse(data); resolve(j.mail || j.userPrincipalName || null); }
        catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

// Exchange a refresh token for a new access token
async function refreshMicrosoftToken(refreshToken) {
  const data = await msPost({
    grant_type: "refresh_token",
    client_id: process.env.MICROSOFT_CLIENT_ID,
    // Optional: refresh-token grants need no secret on a public-client registration
    ...(process.env.MICROSOFT_CLIENT_SECRET ? { client_secret: process.env.MICROSOFT_CLIENT_SECRET } : {}),
    refresh_token: refreshToken,
    scope: MS_SCOPES,
  });
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,  // not always returned
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };
}

// ── PKCE (RFC 7636) ───────────────────────────────────────────────────────────
// Both OAuth flows use PKCE so the authorization code is useless if intercepted.
// This also lets the app run as a PUBLIC client (no client secret shipped in the
// installer) once the Google/Azure registrations are set to desktop/public type —
// the client_secret is only sent when present in the environment.
function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

// OAuth redirects must point at the port this server actually bound — the desktop app
// moves off 3000 when another program holds it (main.js passes the chosen PORT).
function localOrigin() { return `http://localhost:${process.env.PORT || 3000}`; }

// ── Google OAuth ──────────────────────────────────────────────────────────────
function makeOAuth2Client() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET || undefined,   // absent → public-client (PKCE-only) flow
    localOrigin() + "/auth/callback"
  );
}

// Attach the active account (Gmail / IMAP / Microsoft).
// For Microsoft accounts: auto-refresh the access token if it expires soon (< 60 s).
// For Gmail: build an authed googleapis client.
// All IMAP and Microsoft routes use req.account.secret (type will read as "imap").
async function withAuth(req, res, next) {
  try {
    // Allow cross-account ops (e.g. All Mail) by passing ?accountId= or body.accountId
    const overrideId = req.query.accountId || req.body?.accountId;
    const acc = overrideId ? store.getAccount(overrideId, true) : store.getActiveAccount();
    if (!acc) return res.status(401).json({ error: "not_authenticated" });
    req.account = acc;

    if (acc.type === "microsoft") {
      // Refresh if expired or expiring within 60 seconds
      if (acc.secret?.refreshToken &&
          (!acc.secret.expiresAt || Date.now() > acc.secret.expiresAt - 60_000)) {
        try {
          const refreshed = await refreshMicrosoftToken(acc.secret.refreshToken);
          const newSecret = { ...acc.secret, ...refreshed };
          store.updateSecret(acc.id, newSecret, acc.email);
          req.account = { ...acc, secret: newSecret };
        } catch (e) {
          console.error("MS token refresh failed:", e.message);
          return res.status(401).json({ error: "microsoft_token_expired",
            message: "Outlook token expired — please reconnect via Add Mailbox → Outlook." });
        }
      }
      // Expose the Graph access token for route handlers
      req.graphToken = req.account.secret?.accessToken;
    } else if (acc.type === "imap" && acc.secret?.provider === 'zoho' && acc.secret?.refreshToken &&
               (!acc.secret.expiresAt || Date.now() > acc.secret.expiresAt - 60_000)) {
      // Auto-refresh Zoho OAuth token
      try {
        const tok = await zohoPost({ grant_type:'refresh_token', client_id:process.env.ZOHO_CLIENT_ID, client_secret:process.env.ZOHO_CLIENT_SECRET, refresh_token:acc.secret.refreshToken });
        const newSecret = { ...acc.secret, accessToken:tok.access_token, expiresAt: Date.now()+(tok.expires_in||3600)*1000 };
        store.updateSecret(acc.id, newSecret, acc.email);
        req.account = { ...acc, secret: newSecret };
      } catch (e) { console.error("Zoho token refresh failed:", e.message); }
    } else if (acc.type === "imap" && acc.secret?.provider === 'yahoo' && acc.secret?.refreshToken &&
               (!acc.secret.expiresAt || Date.now() > acc.secret.expiresAt - 60_000)) {
      // Auto-refresh Yahoo OAuth token
      try {
        const tok = await yahooPost({ grant_type:'refresh_token', refresh_token:acc.secret.refreshToken });
        const newSecret = { ...acc.secret, accessToken:tok.access_token, expiresAt: Date.now()+(tok.expires_in||3600)*1000 };
        store.updateSecret(acc.id, newSecret, acc.email);
        req.account = { ...acc, secret: newSecret };
      } catch (e) { console.error("Yahoo token refresh failed:", e.message); }
    } else if (acc.type === "gmail") {
      _lastUserActivity = Date.now();       // background download waits while the app is in use
      if (!acc.secret) return res.status(401).json({ error: "not_authenticated" });
      if (gmailCooldownLeft(acc.id)) {
        if (req.method === "GET" && req.path === "/api/emails") req.gmailOffline = true;
        else return gmailQuotaReply(res, acc.id);
      }
      const oauth2 = makeOAuth2Client();
      oauth2.setCredentials(acc.secret);
      // Persist silently-refreshed access tokens back to the account.
      oauth2.on("tokens", (t) => store.updateSecret(acc.id, { ...acc.secret, ...t }, acc.email));
      req.oauth2 = oauth2;
      req.gmail = google.gmail({ version: "v1", auth: oauth2 });
    }
    next();
  } catch (e) {
    console.error("withAuth error:", e.message);
    res.status(500).json({ error: "auth_error" });
  }
}

// ── Version ───────────────────────────────────────────────────────────────────
const _appVersion = (() => { try { return require('../package.json').version; } catch { return '—'; } })();
app.get("/api/version", (req, res) => res.json({ version: _appVersion }));

// ── Auth routes ───────────────────────────────────────────────────────────────
app.get("/auth/login", (req, res) => {
  const oauth2 = makeOAuth2Client();
  const pkce = generatePkcePair();
  req.session.googlePkceVerifier = pkce.verifier;
  const url = oauth2.generateAuthUrl({
    access_type: "offline", prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/gmail.modify",   // read + archive/star/read/trash/labels
      "https://www.googleapis.com/auth/gmail.compose",  // drafts + send
      "https://www.googleapis.com/auth/userinfo.email",
    ],
    code_challenge_method: "S256",
    code_challenge: pkce.challenge,
  });
  res.redirect(url);
});

app.get("/auth/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect("/?error=" + error);
  if (!code) return res.redirect("/?error=no_code");
  try {
    const oauth2 = makeOAuth2Client();
    const codeVerifier = req.session.googlePkceVerifier;
    delete req.session.googlePkceVerifier;
    const { tokens } = await oauth2.getToken(codeVerifier ? { code, codeVerifier } : code);
    let email = null;
    try {
      oauth2.setCredentials(tokens);
      const me = await google.oauth2({ version: "v2", auth: oauth2 }).userinfo.get();
      email = me.data.email;
    } catch {}
    store.upsertGmail(email, tokens);
    res.redirect("/");
  } catch (e) {
    console.error("OAuth callback error:", e.message);
    res.redirect("/?error=oauth_failed");
  }
});

// ── Microsoft OAuth routes ─────────────────────────────────────────────────────
app.get("/auth/microsoft", (req, res) => {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  if (!clientId) return res.status(500).send(
    "MICROSOFT_CLIENT_ID is not set in .env.<br>Please register an Azure app and add the credentials — see the setup guide."
  );
  const redirectUri = process.env.MICROSOFT_REDIRECT_URI || localOrigin() + "/auth/microsoft/callback";
  const pkce = generatePkcePair();
  req.session.msPkceVerifier = pkce.verifier;
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: MS_SCOPES,
    response_mode: "query",
    prompt: "select_account",          // always show account picker
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  });
  res.redirect(MS_TENANT_URL + "/authorize?" + params.toString());
});

app.get("/auth/microsoft/callback", async (req, res) => {
  const { code, error, error_description } = req.query;
  if (error) return res.redirect("/?error=" + encodeURIComponent(error_description || error));
  if (!code) return res.redirect("/?error=no_code_returned");
  try {
    const redirectUri = process.env.MICROSOFT_REDIRECT_URI || localOrigin() + "/auth/microsoft/callback";
    const codeVerifier = req.session.msPkceVerifier;
    delete req.session.msPkceVerifier;
    const data = await msPost({
      grant_type: "authorization_code",
      client_id: process.env.MICROSOFT_CLIENT_ID,
      // Public-client (no secret in env) works once the Azure registration's
      // platform is "Mobile and desktop applications" with public flows allowed.
      ...(process.env.MICROSOFT_CLIENT_SECRET ? { client_secret: process.env.MICROSOFT_CLIENT_SECRET } : {}),
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      code,
      redirect_uri: redirectUri,
      scope: MS_SCOPES,
    });
    const email = await msGetUserEmail(data.access_token);
    const creds = {
      user: email,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
      // Microsoft IMAP / SMTP endpoints (OAuth — no basic-auth fallback)
      imapHost: "outlook.office365.com",  imapPort: 993,  imapSecure: true,
      smtpHost: "smtp.office365.com",     smtpPort: 587,  // 587 = STARTTLS
    };
    const contactsFlow = req.session.msContactsImport;
    delete req.session.msContactsImport;
    const id = store.upsertMicrosoft(email, creds);
    console.log("Microsoft account connected:", email);
    if (contactsFlow) {
      // This was the one-time Contacts.Read consent, not a new sign-in: put the
      // user back on the mailbox they were reading and let the page resume the import.
      if (contactsFlow.prevActiveId && contactsFlow.prevActiveId !== id) store.setActive(contactsFlow.prevActiveId);
      return res.redirect("/?outlookContacts=" + id);
    }
    res.redirect("/");
  } catch (e) {
    console.error("Microsoft OAuth callback error:", e.message);
    res.redirect("/?error=" + encodeURIComponent("Microsoft sign-in failed: " + e.message));
  }
});

// ── Provider config (used by the smart Add Mailbox modal) ─────────────────────
const PROVIDER_DB = {
  // Google
  'gmail.com':       { id:'google',    name:'Gmail',               oauth:true  },
  'googlemail.com':  { id:'google',    name:'Gmail',               oauth:true  },
  // Microsoft
  'outlook.com':     { id:'microsoft', name:'Outlook',             oauth:true  },
  'hotmail.com':     { id:'microsoft', name:'Hotmail / Outlook',   oauth:true  },
  'hotmail.co.in':   { id:'microsoft', name:'Hotmail / Outlook',   oauth:true  },
  'live.com':        { id:'microsoft', name:'Outlook / Live',      oauth:true  },
  'live.in':         { id:'microsoft', name:'Outlook / Live',      oauth:true  },
  'msn.com':         { id:'microsoft', name:'Microsoft',           oauth:true  },
  'outlook.co.in':   { id:'microsoft', name:'Outlook India',       oauth:true  },
  // Zoho (imap varies by datacenter)
  'zohomail.com':    { id:'zoho', name:'Zoho Mail',        imap:{imapHost:'imap.zoho.com', imapPort:993, smtpHost:'smtp.zoho.com', smtpPort:465}, appPwUrl:'https://accounts.zoho.com/home#security/app-passwords' },
  'zoho.com':        { id:'zoho', name:'Zoho Mail',        imap:{imapHost:'imap.zoho.com', imapPort:993, smtpHost:'smtp.zoho.com', smtpPort:465}, appPwUrl:'https://accounts.zoho.com/home#security/app-passwords' },
  'zohomail.in':     { id:'zoho', name:'Zoho Mail India',  imap:{imapHost:'imap.zoho.in',  imapPort:993, smtpHost:'smtp.zoho.in',  smtpPort:465}, appPwUrl:'https://accounts.zoho.in/home#security/app-passwords' },
  'zoho.in':         { id:'zoho', name:'Zoho Mail India',  imap:{imapHost:'imap.zoho.in',  imapPort:993, smtpHost:'smtp.zoho.in',  smtpPort:465}, appPwUrl:'https://accounts.zoho.in/home#security/app-passwords' },
  // Yahoo
  'yahoo.com':       { id:'yahoo', name:'Yahoo Mail', imap:{imapHost:'imap.mail.yahoo.com', imapPort:993, smtpHost:'smtp.mail.yahoo.com', smtpPort:465}, appPwUrl:'https://login.yahoo.com/account/security' },
  'yahoo.co.in':     { id:'yahoo', name:'Yahoo Mail', imap:{imapHost:'imap.mail.yahoo.com', imapPort:993, smtpHost:'smtp.mail.yahoo.com', smtpPort:465}, appPwUrl:'https://login.yahoo.com/account/security' },
  'ymail.com':       { id:'yahoo', name:'Yahoo Mail', imap:{imapHost:'imap.mail.yahoo.com', imapPort:993, smtpHost:'smtp.mail.yahoo.com', smtpPort:465}, appPwUrl:'https://login.yahoo.com/account/security' },
  // Apple iCloud
  'icloud.com':      { id:'icloud', name:'iCloud Mail', imap:{imapHost:'imap.mail.me.com', imapPort:993, smtpHost:'smtp.mail.me.com', smtpPort:587}, appPwUrl:'https://appleid.apple.com/account/manage' },
  'me.com':          { id:'icloud', name:'iCloud Mail', imap:{imapHost:'imap.mail.me.com', imapPort:993, smtpHost:'smtp.mail.me.com', smtpPort:587}, appPwUrl:'https://appleid.apple.com/account/manage' },
  'mac.com':         { id:'icloud', name:'iCloud Mail', imap:{imapHost:'imap.mail.me.com', imapPort:993, smtpHost:'smtp.mail.me.com', smtpPort:587}, appPwUrl:'https://appleid.apple.com/account/manage' },
  // ProtonMail
  'proton.me':       { id:'proton', name:'Proton Mail', bridge:true },
  'protonmail.com':  { id:'proton', name:'Proton Mail', bridge:true },
  'pm.me':           { id:'proton', name:'Proton Mail', bridge:true },
  // Fastmail
  'fastmail.com':    { id:'fastmail', name:'Fastmail', imap:{imapHost:'imap.fastmail.com', imapPort:993, smtpHost:'smtp.fastmail.com', smtpPort:465}, appPwUrl:'https://www.fastmail.com/settings/security/u-apppasswords' },
  'fastmail.fm':     { id:'fastmail', name:'Fastmail', imap:{imapHost:'imap.fastmail.com', imapPort:993, smtpHost:'smtp.fastmail.com', smtpPort:465}, appPwUrl:'https://www.fastmail.com/settings/security/u-apppasswords' },
  // Rediff (India)
  'rediffmail.com':  { id:'rediff', name:'Rediff Mail', imap:{imapHost:'imap.rediffmail.com', imapPort:993, smtpHost:'smtp.rediffmail.com', smtpPort:587} },
};

app.get("/api/provider-config", (req, res) => {
  const email   = (req.query.email || "").toLowerCase().trim();
  const domain  = email.split("@")[1] || "";
  const provider = PROVIDER_DB[domain] || null;
  // Tell the client whether Zoho / Yahoo OAuth is actually configured
  const zohoReady  = !!(process.env.ZOHO_CLIENT_ID  && process.env.ZOHO_CLIENT_SECRET);
  const yahooReady = !!(process.env.YAHOO_CLIENT_ID && process.env.YAHOO_CLIENT_SECRET);
  if (provider?.id === 'zoho')  provider.oauthReady = zohoReady;
  if (provider?.id === 'yahoo') provider.oauthReady = yahooReady;
  res.json({ domain, provider });
});

// ── Zoho OAuth ─────────────────────────────────────────────────────────────────
function zohoBase() {
  return (process.env.ZOHO_DC || 'com') === 'in'
    ? 'https://accounts.zoho.in' : 'https://accounts.zoho.com';
}
function zohoPost(params) {
  const body = Object.entries(params).map(([k,v]) => encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&');
  const url  = new URL(zohoBase() + '/oauth/v2/token');
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: url.hostname, path: url.pathname,
      method: 'POST', headers: { 'Content-Type':'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let d = ''; res.on('data', c => d+=c);
      res.on('end', () => { try { const j=JSON.parse(d); if(j.error) return reject(new Error(j.error)); resolve(j); } catch(e){reject(e);} });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

app.get("/auth/zoho", (req, res) => {
  const clientId = process.env.ZOHO_CLIENT_ID;
  if (!clientId) return res.status(500).send("ZOHO_CLIENT_ID not set in .env — see setup guide.");
  const redirectUri = process.env.ZOHO_REDIRECT_URI || localOrigin() + "/auth/zoho/callback";
  const params = new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri,
    scope: "ZohoMail.messages.READ,ZohoMail.messages.CREATE,ZohoMail.messages.UPDATE,ZohoMail.folders.READ,ZohoMail.accounts.READ,IMAP.AccessToken",
    access_type: "offline", prompt: "consent",
  });
  res.redirect(zohoBase() + "/oauth/v2/auth?" + params.toString());
});

app.get("/auth/zoho/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error || !code) return res.redirect("/?error=zoho_auth_cancelled");
  try {
    const redirectUri = process.env.ZOHO_REDIRECT_URI || localOrigin() + "/auth/zoho/callback";
    const tok = await zohoPost({ grant_type:"authorization_code", client_id:process.env.ZOHO_CLIENT_ID, client_secret:process.env.ZOHO_CLIENT_SECRET, code, redirect_uri:redirectUri });
    // Get user email from Zoho Mail API
    const dc = (process.env.ZOHO_DC || 'com') === 'in' ? 'in' : 'com';
    let email = null;
    try {
      const acctData = await new Promise((res2, rej2) => {
        const r = https.request({ hostname:`mail.zoho.${dc}`, path:'/api/accounts',
          headers:{ Authorization:`Zoho-oauthtoken ${tok.access_token}` }
        }, (resp) => { let d=''; resp.on('data',c=>d+=c); resp.on('end',()=>{ try{res2(JSON.parse(d));}catch{res2({});} }); });
        r.on('error', rej2); r.end();
      });
      email = acctData?.data?.[0]?.emailAddress || null;
    } catch {}
    const creds = {
      user: email, accessToken: tok.access_token, refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000, provider: 'zoho',
      imapHost: `imap.zoho.${dc}`, imapPort: 993, imapSecure: true,
      smtpHost: `smtp.zoho.${dc}`, smtpPort: 465,
    };
    store.addImap(email, email, creds);
    console.log("Zoho account connected:", email);
    res.redirect("/");
  } catch (e) {
    console.error("Zoho OAuth error:", e.message);
    res.redirect("/?error=" + encodeURIComponent("Zoho sign-in failed: " + e.message));
  }
});

// ── Yahoo OAuth ─────────────────────────────────────────────────────────────────
function yahooPost(params) {
  const clientId     = process.env.YAHOO_CLIENT_ID;
  const clientSecret = process.env.YAHOO_CLIENT_SECRET;
  const body = Object.entries(params).map(([k,v]) => encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&');
  const auth = Buffer.from(clientId + ':' + clientSecret).toString('base64');
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: 'api.login.yahoo.com', path: '/oauth2/get_token',
      method: 'POST', headers: { 'Content-Type':'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + auth, 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let d = ''; res.on('data', c => d+=c);
      res.on('end', () => { try { const j=JSON.parse(d); if(j.error) return reject(new Error(j.error_description||j.error)); resolve(j); } catch(e){reject(e);} });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

app.get("/auth/yahoo", (req, res) => {
  const clientId = process.env.YAHOO_CLIENT_ID;
  if (!clientId) return res.status(500).send("YAHOO_CLIENT_ID not set in .env — see setup guide.");
  const redirectUri = process.env.YAHOO_REDIRECT_URI || localOrigin() + "/auth/yahoo/callback";
  const params = new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri,
    scope: "mail-r mail-w", language: "en-us",
  });
  res.redirect("https://api.login.yahoo.com/oauth2/request_auth?" + params.toString());
});

app.get("/auth/yahoo/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error || !code) return res.redirect("/?error=yahoo_auth_cancelled");
  try {
    const redirectUri = process.env.YAHOO_REDIRECT_URI || localOrigin() + "/auth/yahoo/callback";
    const tok = await yahooPost({ grant_type:"authorization_code", code, redirect_uri:redirectUri });
    // Yahoo returns xoauth_yahoo_guid; get email from profile
    let email = null;
    try {
      const profileData = await new Promise((res2, rej2) => {
        const r = https.request({ hostname:'api.login.yahoo.com', path:'/openid/v1/userinfo',
          headers:{ Authorization:`Bearer ${tok.access_token}` }
        }, (resp) => { let d=''; resp.on('data',c=>d+=c); resp.on('end',()=>{ try{res2(JSON.parse(d));}catch{res2({});} }); });
        r.on('error', rej2); r.end();
      });
      email = profileData?.email || null;
    } catch {}
    const creds = {
      user: email, accessToken: tok.access_token, refreshToken: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000, provider: 'yahoo',
      imapHost: 'imap.mail.yahoo.com', imapPort: 993, imapSecure: true,
      smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465,
    };
    store.addImap(email, email, creds);
    console.log("Yahoo account connected:", email);
    res.redirect("/");
  } catch (e) {
    console.error("Yahoo OAuth error:", e.message);
    res.redirect("/?error=" + encodeURIComponent("Yahoo sign-in failed: " + e.message));
  }
});

// Sign out = remove the active account; others (if any) remain.
app.post("/auth/logout", (req, res) => {
  const active = store.getActiveAccount();
  if (active) store.removeAccount(active.id);
  res.json({ ok: true, remaining: store.listAccounts().length });
});
app.get("/auth/status", (req, res) => {
  const accounts = store.listAccounts();
  const active = accounts.find(a => a.active) || accounts[0];
  res.json({ authenticated: accounts.length > 0, email: active?.email, activeId: active?.id, accounts });
});

// ── Account management ─────────────────────────────────────────────────────────
app.get("/api/accounts", (req, res) => res.json({ accounts: store.listAccounts(), presets: imap.PRESETS }));

app.post("/api/accounts/:id/activate", (req, res) => { store.setActive(parseInt(req.params.id)); res.json({ ok: true }); });
app.delete("/api/accounts/:id", (req, res) => { store.removeAccount(parseInt(req.params.id)); res.json({ ok: true, remaining: store.listAccounts().length }); });

app.post("/api/accounts/imap", async (req, res) => {
  try {
    const { email, label, user, pass, imapHost, imapPort, imapSecure, smtpHost, smtpPort } = req.body;
    if (!user || !pass || !imapHost || !smtpHost) return res.status(400).json({ error: "user, pass, imapHost and smtpHost are required" });
    const creds = {
      user, pass, imapHost, smtpHost,
      imapPort: parseInt(imapPort) || 993, imapSecure: imapSecure !== false,
      smtpPort: parseInt(smtpPort) || 465,
    };
    await imap.testConnection(creds);              // throws if login/host is wrong
    const id = store.addImap(email || user, label || email || user, creds);
    res.json({ ok: true, id });
  } catch (e) {
    const detail = e.responseText || e.response || e.message || "unknown error";
    console.error("Add IMAP error:", detail, e.code || "");
    let msg = "Connection failed: " + detail;
    if (e.authenticationFailed || /auth|login|credential|basic|disabled/i.test(detail)) {
      // Provider-aware error hint
      const host = (req.body.imapHost || "").toLowerCase();
      let hint = "Check the app password is correct (16 chars).";
      if (/zoho/i.test(host)) {
        hint = "Zoho login rejected. Two common causes:\n" +
               "1. IMAP not enabled — go to Zoho Mail → Settings → Mail → IMAP Access → Enable.\n" +
               "2. Wrong app password — regenerate at accounts.zoho.com/home#security/app-passwords";
      } else if (/outlook|office365|microsoft/i.test(host)) {
        hint = "Outlook/Microsoft 365 has disabled basic-auth IMAP for most accounts. " +
               "Use 'Sign in with Microsoft' (OAuth) instead.";
      } else if (/yahoo/i.test(host)) {
        hint = "Yahoo login rejected. Generate an app password at login.yahoo.com/account/security.";
      } else if (/icloud|apple|me\.com/i.test(host)) {
        hint = "iCloud login rejected. Generate an app-specific password at appleid.apple.com.";
      }
      msg = "Login rejected by the server. " + hint;
    }
    res.status(400).json({ error: msg });
  }
});

// ── Gmail thread metadata, batched ────────────────────────────────────────────
// A list page needs one threads.get per conversation (up to 100). Gmail's batch
// endpoint carries up to 50 of those in one HTTP round-trip, which removes most
// of the per-request overhead. Anything a batch doesn't hand back (batch error,
// a per-item 429) falls back to an individual call, so the result never shrinks.
// Returns thread resources in `ids` order; null where even the fallback failed.
//
// Quota: Gmail allows ~15,000 units per user per minute and each threads.get
// costs 10, so refetching a 100-thread page on every reload burned ~1,000
// units and a burst of folder switches hit "Quota exceeded". Thread metadata
// is therefore cached per account and kept honest with the History API: one
// history.list (2 units) names every thread that changed since the last sync
// (new messages, read/star/label changes, deletes), and only those — plus
// threads never seen before — are fetched again.
const GMAIL_META_HEADERS = ["From", "To", "Cc", "Subject", "Date", "Content-Type", "List-Unsubscribe", "Precedence"];
const GMAIL_BATCH_SIZE = 25;              // 25 × 10 units ≈ Gmail's per-second burst allowance
const GMAIL_META_CACHE_MAX = 3000;        // threads per account kept in memory
const GMAIL_META_DB_MAX = 100_000;        // threads per account kept on disk (background download fills it)
const _gmailMetaCache = new Map();        // accountId → { threads: Map(id → resource), historyId }

// Once Gmail says "Quota exceeded" for a mailbox, every further call in the same
// minute is refused too — and still counts. So stop asking for a while instead of
// hammering: requests for that mailbox fail fast until the cooldown ends.
const GMAIL_COOLDOWN_MS = 60_000;
const _gmailCooldown = new Map();         // accountId → epoch ms when calls may resume
const isGmailQuota = e => /quota|rate ?limit|ratelimitexceeded|too many requests/i.test(e?.message || "") || e?.code === 429 || e?.status === 429;
const _gmailLastQuota = new Map();        // accountId → when Gmail last said "too many"
function gmailNoteQuota(accountId) {
  _gmailLastQuota.set(accountId, Date.now());
  _gmailCooldown.set(accountId, Date.now() + GMAIL_COOLDOWN_MS);
  console.warn("[gmail] quota hit for account " + accountId + " — pausing calls for " + GMAIL_COOLDOWN_MS / 1000 + "s");
}
function gmailCooldownLeft(accountId) {
  const until = _gmailCooldown.get(accountId) || 0;
  return until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : 0;
}
function gmailQuotaReply(res, accountId) {
  const s = gmailCooldownLeft(accountId) || 60;
  return res.status(429).json({ rateLimited: true, retryAfter: s,
    error: `Gmail is limiting requests for this mailbox — retrying automatically in ${s}s. Saved emails stay available.` });
}

// Bring an account's cache up to date; returns it. On any doubt (no baseline,
// history expired, too many changes) the cache is emptied rather than trusted.
async function gmailSyncCache(accountId, gmail) {
  let state = _gmailMetaCache.get(accountId);
  if (!state) {
    // Start from the copy saved on disk, so an app restart doesn't refetch everything.
    try { state = store.gmailMetaLoad(accountId, GMAIL_META_CACHE_MAX); }
    catch { state = { threads: new Map(), historyId: null }; }
    _gmailMetaCache.set(accountId, state);
  }
  if (state.historyId) {
    try {
      let pageToken, latest = state.historyId, pages = 0;
      const changed = new Set();
      do {
        const r = await gmail.users.history.list({ userId: "me", startHistoryId: state.historyId, maxResults: 500, ...(pageToken ? { pageToken } : {}) });
        for (const h of r.data.history || []) {
          for (const k of ["messages", "messagesAdded", "messagesDeleted", "labelsAdded", "labelsRemoved"])
            for (const x of h[k] || []) { const tid = (x.message || x).threadId; if (tid) changed.add(tid); }
        }
        if (r.data.historyId) latest = r.data.historyId;
        pageToken = r.data.nextPageToken;
      } while (pageToken && ++pages < 40);
      if (pageToken) { state.threads.clear(); store.gmailMetaClear(accountId); }   // too much churn — start clean
      else { changed.forEach(tid => state.threads.delete(tid)); if (changed.size) store.gmailMetaDelete(accountId, [...changed]); }
      state.historyId = latest;
      store.gmailHistorySet(accountId, latest);
      return state;
    } catch (e) {
      // Over quota: keep the cache — it's still the best copy we have.
      if (isGmailQuota(e)) { gmailNoteQuota(accountId); throw e; }
      state.threads.clear();                            // 404 = history window expired
      try { store.gmailMetaClear(accountId); } catch {}
    }
  }
  try { state.historyId = (await gmail.users.getProfile({ userId: "me" })).data.historyId || null; }
  catch (e) { if (isGmailQuota(e)) { gmailNoteQuota(accountId); throw e; } state.historyId = null; }
  try { store.gmailHistorySet(accountId, state.historyId); } catch {}
  return state;
}

// syncing: an already-started gmailSyncCache() — callers kick it off alongside
// their messages.list so the two round-trips overlap instead of queueing.
// latestIds: newest message id per thread, when the caller knows it — a cached
// copy that doesn't contain it missed a reply and is refetched.
async function gmailThreadsMeta(accountId, oauth2, gmail, ids, syncing, latestIds) {
  const out = new Array(ids.length).fill(null);
  const state = await (syncing || gmailSyncCache(accountId, gmail));
  ids.forEach((id, i) => {
    let hit = state.threads.get(id);
    // Not in memory: the saved copy on disk (filled by the background download)
    // is just as current — history sync removes stale rows from both.
    if (!hit && state.historyId) {
      try { hit = store.gmailMetaGet(accountId, id); } catch {}
      if (hit) state.threads.set(id, hit);
    }
    if (hit && (!latestIds?.[i] || (hit.messages || []).some(m => m.id === latestIds[i]))) out[i] = hit;
  });
  const need = ids.map((id, i) => out[i] ? -1 : i).filter(i => i >= 0);
  if (need.length) {
    const fetched = await gmailFetchThreadsMeta(oauth2, gmail, need.map(i => ids[i]), accountId);
    const toSave = [];
    need.forEach((i, k) => {
      out[i] = fetched[k];
      // Only cache when we hold a history baseline — otherwise nothing would
      // ever tell us this copy went stale.
      if (fetched[k] && state.historyId) { state.threads.delete(ids[i]); state.threads.set(ids[i], fetched[k]); toSave.push([ids[i], gmailSlimThread(fetched[k])]); }
    });
    while (state.threads.size > GMAIL_META_CACHE_MAX) state.threads.delete(state.threads.keys().next().value);
    if (toSave.length) {
      try { store.gmailMetaPut(accountId, toSave); store.gmailMetaTrim(accountId, GMAIL_META_DB_MAX); }
      catch (e) { console.error("[gmail] meta cache save failed:", e.message); }
    }
    // Some threads couldn't be fetched because Gmail is rate-limiting: fail the
    // whole page so the app keeps its saved list instead of showing a partial one.
    if (fetched.quotaHit && out.some(x => !x)) throw Object.assign(new Error("Quota exceeded (Gmail rate limit)"), { code: 429 });
  }
  return out;
}

async function gmailFetchThreadsMeta(oauth2, gmail, ids, accountId) {
  const out = new Array(ids.length).fill(null);
  let quotaHit = false;
  let token = null;
  try { token = (await oauth2.getAccessToken())?.token; } catch {}
  if (token) {
    const qs = "format=metadata&" + GMAIL_META_HEADERS.map(h => "metadataHeaders=" + encodeURIComponent(h)).join("&");
    // Batches go one after another — items inside a batch still count against
    // the per-user rate, so firing them all in parallel would recreate the burst.
    for (let start = 0; start < ids.length; start += GMAIL_BATCH_SIZE) {
      const boundary = "mm_batch_" + crypto.randomBytes(8).toString("hex");
      const body = ids.slice(start, start + GMAIL_BATCH_SIZE).map((id, j) =>
        `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <t${start + j}>\r\n\r\n` +
        `GET /gmail/v1/users/me/threads/${encodeURIComponent(id)}?${qs}\r\n\r\n`
      ).join("") + `--${boundary}--\r\n`;
      try {
        const r = await fetch("https://gmail.googleapis.com/batch/gmail/v1", {
          method: "POST", body, signal: AbortSignal.timeout(30000),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/mixed; boundary=${boundary}` },
        });
        // A failed batch means the rest would fail too — leave it to the fallback.
        if (!r.ok) { if (r.status === 429) quotaHit = true; break; }
        const rb = (r.headers.get("content-type") || "").match(/boundary=("?)([^";]+)\1/i)?.[2];
        if (!rb) break;
        for (const part of (await r.text()).split("--" + rb)) {
          const idx = part.match(/Content-ID:\s*<response-t(\d+)>/i)?.[1];
          const st = part.match(/HTTP\/1\.1\s+(\d{3})/)?.[1];
          if (st === "429" || (st === "403" && /rateLimit|quota/i.test(part))) quotaHit = true;
          if (idx === undefined || st !== "200") continue;
          const js = part.indexOf("{");
          if (js < 0) continue;
          try { out[+idx] = JSON.parse(part.slice(js, part.lastIndexOf("}") + 1)); } catch {}
        }
      } catch { break; }
      if (quotaHit) break;                 // the next batch would be refused too
    }
  }
  // A few at a time: Gmail also caps bursts (~250 units/s per user), and firing
  // every leftover at once is exactly what used to trip "Quota exceeded".
  // Never retry one by one when Gmail has already said "too many" — each refused
  // call still counts and only stretches the lockout.
  const missing = quotaHit ? [] : ids.map((_, i) => i).filter(i => !out[i]);
  await Promise.all(Array.from({ length: Math.min(4, missing.length) }, async () => {
    for (let i; !quotaHit && (i = missing.shift()) !== undefined; ) {
      try {
        out[i] = (await gmail.users.threads.get({ userId: "me", id: ids[i], format: "metadata", metadataHeaders: GMAIL_META_HEADERS })).data;
      } catch (e) {
        if (isGmailQuota(e)) { quotaHit = true; break; }
        console.error("Thread fetch error:", ids[i], e.message);
      }
    }
  }));
  if (quotaHit && accountId != null) gmailNoteQuota(accountId);
  out.quotaHit = quotaHit;
  return out;
}

// Only the fields the list needs — keeps the on-disk copy of a big mailbox small.
function gmailSlimThread(t) {
  return {
    id: t.id, historyId: t.historyId,
    messages: (t.messages || []).map(m => ({
      id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: m.snippet, internalDate: m.internalDate,
      payload: { mimeType: m.payload?.mimeType, headers: m.payload?.headers || [] },
    })),
  };
}

// ── Background download of every Gmail conversation ──────────────────────────
// While the app sits idle, walk the whole mailbox (newest → oldest) and save each
// conversation's details to disk. Afterwards any page, search or "jump to date"
// only costs Gmail one cheap list call — the details come from the saved copy.
// Gentle on quota: one batch of 25 threads (~250 units) every 6 s ≈ 2,500 of the
// 15,000 units/min Gmail allows, paused while the app is in use or rate-limited.
const BF_IDLE_MS = 20_000;                 // wait this long after the last app request
const BF_STEP_MS = 6_000;
const BF_BATCH = 25;
let _lastUserActivity = Date.now();
let _bfBusy = false;
const _bfQueue = new Map();                // accountId → { from: pageToken, next, ids: [] }
const _bfTotal = new Map();                // accountId → threadsTotal from the profile
const _bfLast  = new Map();                // accountId → last step time (status display)
const gmailBackfillEnabled = () => store.kvGet("gmail_backfill_off") !== "1";

function gmailClientFor(acc) {
  const oauth2 = makeOAuth2Client();
  oauth2.setCredentials(acc.secret);
  oauth2.on("tokens", t => store.updateSecret(acc.id, { ...acc.secret, ...t }, acc.email));
  return { oauth2, gmail: google.gmail({ version: "v1", auth: oauth2 }) };
}

async function gmailBackfillStep(acc) {
  const { oauth2, gmail } = gmailClientFor(acc);
  const state = await gmailSyncCache(acc.id, gmail);          // history baseline keeps saved rows honest
  if (!state.historyId) return;
  if (!_bfTotal.has(acc.id)) {
    try { _bfTotal.set(acc.id, (await gmail.users.getProfile({ userId: "me" })).data.threadsTotal || 0); } catch {}
  }
  const bf = store.gmailBackfillGet(acc.id);
  let q = _bfQueue.get(acc.id);
  if (q && q.from !== (bf.page_token || null)) q = null;      // cache was reset meanwhile — start over
  // Find the next ids that aren't saved yet (a few list pages at most per step)
  for (let pages = 0; (!q || !q.ids.length) && pages < 4; pages++) {
    if (q) {                                                   // finished this page — move on
      store.gmailBackfillSet(acc.id, q.next, !q.next);
      if (!q.next) { _bfQueue.delete(acc.id); console.log("[backfill] account " + acc.id + ": every conversation saved"); return; }
    }
    const from = q ? q.next : (bf.page_token || null);
    const r = await gmail.users.messages.list({ userId: "me", maxResults: 500, ...(from ? { pageToken: from } : {}) });
    const seen = new Set(), ids = [];
    for (const m of r.data.messages || []) {
      if (seen.has(m.threadId)) continue;
      seen.add(m.threadId);
      if (!state.threads.has(m.threadId) && !store.gmailMetaHas(acc.id, m.threadId)) ids.push(m.threadId);
    }
    q = { from, next: r.data.nextPageToken || null, ids };
    _bfQueue.set(acc.id, q);
  }
  if (!q.ids.length) return;
  const batch = q.ids.splice(0, BF_BATCH);
  const fetched = await gmailFetchThreadsMeta(oauth2, gmail, batch, acc.id);
  const toSave = [];
  batch.forEach((id, k) => { if (fetched[k]) toSave.push([id, gmailSlimThread(fetched[k])]); });
  if (fetched.quotaHit) q.ids.unshift(...batch.filter((_, k) => !fetched[k]));   // try those again later
  if (toSave.length) store.gmailMetaPut(acc.id, toSave);
  _bfLast.set(acc.id, Date.now());
}

async function gmailBackfillTick() {
  if (_bfBusy || !gmailBackfillEnabled() || Date.now() - _lastUserActivity < BF_IDLE_MS) return;
  _bfBusy = true;
  try {
    for (const a of store.listAccounts()) {
      if (a.type !== "gmail" || gmailCooldownLeft(a.id)) continue;
      // Gmail limited this mailbox recently — leave its allowance to the user for a while.
      if (Date.now() - (_gmailLastQuota.get(a.id) || 0) < 10 * 60_000) continue;
      if (store.gmailBackfillGet(a.id).done) continue;
      if (store.gmailMetaCount(a.id) >= GMAIL_META_DB_MAX) continue;
      const acc = store.getAccount(a.id, true);
      if (!acc?.secret) continue;
      try { await gmailBackfillStep(acc); }
      catch (e) { if (isGmailQuota(e)) { if (!gmailCooldownLeft(a.id)) gmailNoteQuota(a.id); } else console.error("[backfill] account " + a.id + ":", e.message); }
      break;                                                   // one mailbox per step
    }
  } finally { _bfBusy = false; }
}
setInterval(() => { gmailBackfillTick().catch(() => {}); }, BF_STEP_MS).unref?.();

app.get("/api/backfill/status", (req, res) => {
  const accounts = store.listAccounts().filter(a => a.type === "gmail").map(a => {
    const bf = store.gmailBackfillGet(a.id);
    return { id: a.id, email: a.email, saved: store.gmailMetaCount(a.id), total: _bfTotal.get(a.id) || null,
             done: !!bf.done, lastStep: _bfLast.get(a.id) || null };
  });
  res.json({ enabled: gmailBackfillEnabled(), accounts });
});
app.post("/api/backfill/enabled", (req, res) => {
  store.kvSet("gmail_backfill_off", req.body?.enabled ? "0" : "1");
  res.json({ enabled: gmailBackfillEnabled() });
});

// ── All Mail — fetch inbox from every connected account and merge ─────────────
app.get("/api/emails/all", async (req, res) => {
  try {
    // listAccounts() strips secrets — re-fetch each with withSecret=true
    const accounts = store.listAccounts().map(a => store.getAccount(a.id, true)).filter(Boolean);
    const allEmails = [];

    await Promise.all(accounts.map(async (acc) => {
      try {
        let emails = [];

        if (acc.type === "imap") {
          const result = await imap.list(acc.secret, { q: "in:inbox" });
          emails = result.emails || [];

        } else if (acc.type === "microsoft") {
          let secret = acc.secret || {};
          if (secret.refreshToken && (!secret.expiresAt || Date.now() > secret.expiresAt - 60_000)) {
            try {
              const refreshed = await refreshMicrosoftToken(secret.refreshToken);
              secret = { ...secret, ...refreshed };
              store.updateSecret(acc.id, secret, acc.email);
            } catch {}
          }
          if (secret.accessToken) {
            const result = await graph.list(secret.accessToken, acc.email, { q: "in:inbox" });
            emails = result.emails || [];
          }

        } else if (acc.type === "gmail") {
          if (!acc.secret) return;
          const oauth2 = makeOAuth2Client();
          oauth2.setCredentials(acc.secret);
          oauth2.on("tokens", t => store.updateSecret(acc.id, { ...acc.secret, ...t }, acc.email));
          const gmail = google.gmail({ version: "v1", auth: oauth2 });
          const threadsRes = await gmail.users.threads.list({ userId: "me", q: "in:inbox", maxResults: 20 });
          const threads = threadsRes.data.threads || [];
          const metas = await gmailThreadsMeta(acc.id, oauth2, gmail, threads.map(t => t.id));
          const threadEmails = threads.map((t, i) => {
            try {
              if (!metas[i]) return null;
              const msgs = metas[i].messages || [];
              const first = msgs[0], last = msgs[msgs.length - 1] || first;
              const hdr = (m, n) => (m?.payload?.headers||[]).find(h=>h.name.toLowerCase()===n.toLowerCase())?.value||"";
              // Same "did I send the last message?" signal as the single-account
              // mapper — recomputed here because this branch is a separate, slimmer path.
              const myEmail = (acc.email || "").toLowerCase();
              const isSentByMe = !!myEmail && hdr(last, "From").toLowerCase().includes(myEmail);
              return {
                id: t.id, subject: hdr(first,"Subject")||"(no subject)",
                sender: hdr(last,"From"), to: hdr(last,"To"), cc: hdr(last,"Cc"),
                date: hdr(last,"Date"), snippet: htmlToText(last?.snippet||""),
                _sortTs: Number(last?.internalDate) || 0,
                count: msgs.length,
                unread: msgs.some(m=>(m.labelIds||[]).includes("UNREAD")),
                starred: msgs.some(m=>(m.labelIds||[]).includes("STARRED")),
                importance: msgs.some(m=>(m.labelIds||[]).includes("IMPORTANT")) ? "high" : "normal",
                categories: [],
                hasAttachments: msgs.some(m => /multipart\/mixed/i.test(hdr(m, "Content-Type"))),
                // Bulk-mail signal — List-Unsubscribe / Precedence: bulk mark automated/marketing
                // mail far more reliably than keyword matching on subject/snippet.
                isBulk: msgs.some(m => hdr(m, "List-Unsubscribe") || /bulk/i.test(hdr(m, "Precedence"))),
                isSentByMe,
                hasCalendar: msgs.some(m => /text\/calendar/i.test(hdr(m, "Content-Type"))),
              };
            } catch { return null; }
          });
          emails = threadEmails.filter(Boolean);
        }

        // Tag every email with its originating account
        emails.forEach(e => { e._accountId = acc.id; e._accountEmail = acc.email; e._accountType = acc.type; });
        try { enrichWithSenderStats(acc.id, emails); } catch {}
        allEmails.push(...emails);
      } catch (e) {
        console.error(`All Mail — account ${acc.id} (${acc.email}):`, e.message);
      }
    }));

    // Newest first — prefer _sortTs (epoch-ms from internalDate, reliable); fall back to Date header parse
    allEmails.sort((a, b) => (b._sortTs || Date.parse(b.date) || 0) - (a._sortTs || Date.parse(a.date) || 0));
    res.json({ emails: allEmails.slice(0, 80), nextPageToken: null });
  } catch (e) {
    console.error("All Mail error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Gmail thread resources → list rows (shared by the live list and the saved-copy list).
function gmailMapThreads(req, threads, metas) {
  return threads.map((t, i) => {
    try {
      if (!metas[i]) return null;
      const msgs = metas[i].messages || [];
      const firstMsg = msgs[0];
      const lastMsg = msgs[msgs.length - 1] || firstMsg;
      const hdr = (m, name) => (m?.payload?.headers || []).find(h => h.name.toLowerCase() === name.toLowerCase())?.value || "";
      // If the user sent the last message, show the OTHER party (not yourself) as sender
      const myEmail = (req.account.email || "").toLowerCase();
      const lastFrom = hdr(lastMsg, "From").toLowerCase();
      // Guard against blank myEmail: ''.includes('') is always true, which would mark
      // every thread as sent-by-me and break the conversation-partner display.
      const isSentByMe = !!myEmail && lastFrom.includes(myEmail);
      // Find the most recent message NOT from the user to show as the conversation partner
      const otherMsg = isSentByMe
        ? [...msgs].reverse().find(m => !hdr(m, "From").toLowerCase().includes(myEmail)) || firstMsg
        : lastMsg;
      return {
        id: t.id, messageId: lastMsg?.id,
        subject: hdr(firstMsg, "Subject") || "(no subject)",
        sender: hdr(otherMsg, "From"),  // always show conversation partner, not yourself
        to: hdr(lastMsg, "To"),
        cc: hdr(lastMsg, "Cc"),
        date: hdr(lastMsg, "Date"),     // latest activity time (display only)
        _sortTs: Number(lastMsg?.internalDate) || 0,  // Gmail epoch-ms — reliable sort key (not the spoofable Date header)
        snippet: htmlToText(lastMsg?.snippet || ""),
        count: msgs.length,             // number of messages in the conversation
        unread: msgs.some(m => (m.labelIds || []).includes("UNREAD")),
        starred: msgs.some(m => (m.labelIds || []).includes("STARRED")),
        // Gmail's own priority signal — the IMPORTANT label (yellow arrow in Gmail)
        importance: msgs.some(m => (m.labelIds || []).includes("IMPORTANT")) ? "high" : "normal",
        categories: [],
        // metadata format can't return MIME parts, so infer attachments from the
        // top-level Content-Type — multipart/mixed is Gmail's marker for a real
        // (non-inline) attachment. Best-effort hint; the reader shows the exact list.
        hasAttachments: msgs.some(m => /multipart\/mixed/i.test(hdr(m, "Content-Type"))),
        // Bulk-mail signal — List-Unsubscribe / Precedence: bulk mark automated/marketing
        // mail far more reliably than keyword matching on subject/snippet.
        isBulk: msgs.some(m => hdr(m, "List-Unsubscribe") || /bulk/i.test(hdr(m, "Precedence"))),
        // Action-label signals (see actionRegex in the frontend):
        // isSentByMe → the last message is ours, so the ball is in their court ("Pending").
        isSentByMe,
        // hasCalendar → a calendar invite part; Content-Type is already in metadataHeaders.
        hasCalendar: msgs.some(m => /text\/calendar/i.test(hdr(m, "Content-Type"))),
      };
    } catch (threadErr) {
      console.error("Thread parse error:", t.id, threadErr.message);
      return null;
    }
  });
}

// Gmail is refusing calls: answer from the conversations saved on this computer
// rather than leaving an empty screen. Handles folder views, before:, from: and
// plain words; anything else (or an older page) returns null → the usual error.
function gmailOfflineList(req) {
  if (req.query.pageToken) return null;
  const q = String(req.query.q || "in:inbox").trim();
  const LABEL = { "in:inbox": "INBOX", "in:sent": "SENT", "is:starred": "STARRED", "is:unread": "UNREAD",
    "in:drafts": "DRAFT", "in:draft": "DRAFT", "is:important": "IMPORTANT", "in:spam": "SPAM", "in:trash": "TRASH" };
  const need = [], words = [], froms = [];
  let before = 0, anywhere = false, archive = false;
  for (const tok of q.match(/"[^"]*"|\S+/g) || []) {
    const t = tok.toLowerCase();
    if (LABEL[t]) need.push(LABEL[t]);
    else if (t === "in:anywhere" || t === "-in:spam" || t === "-in:trash") anywhere = true;
    else if (t === "in:archive") archive = true;
    else if (/^before:\d{4}\/\d{1,2}\/\d{1,2}$/.test(t)) { const [y, m, d] = t.slice(7).split("/").map(Number); before = new Date(y, m - 1, d).getTime(); }
    else if (t.startsWith("from:")) froms.push(t.slice(5).replace(/"/g, ""));
    else if (/^-?[a-z_]+:/.test(t)) return null;            // an operator we can't answer offline
    else words.push(t.replace(/"/g, ""));
  }
  const hdr = (m, n) => (m?.payload?.headers || []).find(h => h.name.toLowerCase() === n)?.value || "";
  const hits = [];
  for (const [id, th] of store.gmailMetaIter(req.account.id)) {
    const msgs = th.messages || [];
    if (!msgs.length) continue;
    const labels = new Set(msgs.flatMap(m => m.labelIds || []));
    if (!need.every(l => labels.has(l))) continue;
    if (archive && (labels.has("INBOX") || labels.has("SENT") && !labels.has("INBOX") && msgs.every(m => (m.labelIds || []).includes("SENT")))) continue;
    if (!need.includes("SPAM") && !need.includes("TRASH") && (labels.has("SPAM") || labels.has("TRASH")) &&
        msgs.every(m => (m.labelIds || []).some(l => l === "SPAM" || l === "TRASH"))) continue;
    const ts = Math.max(...msgs.map(m => Number(m.internalDate) || 0));
    if (before && ts >= before) continue;
    if (froms.length && !froms.every(f => msgs.some(m => hdr(m, "from").toLowerCase().includes(f)))) continue;
    if (words.length) {
      const hay = msgs.map(m => hdr(m, "subject") + " " + hdr(m, "from") + " " + hdr(m, "to") + " " + (m.snippet || "")).join(" ").toLowerCase();
      if (!words.every(w => hay.includes(w))) continue;
    }
    hits.push({ id, ts, th });
  }
  if (!need.length && !anywhere && !archive && !words.length && !froms.length) return null;
  hits.sort((x, y) => y.ts - x.ts);
  const top = hits.slice(0, Math.min(parseInt(req.query.maxResults) || 50, 200));
  return gmailMapThreads(req, top.map(h => ({ id: h.id })), top.map(h => h.th)).filter(Boolean);
}
function gmailOfflineReply(req, res) {
  let emails = null;
  try { emails = gmailOfflineList(req); } catch (e) { console.error("[gmail] offline list failed:", e.message); }
  if (!emails) return gmailQuotaReply(res, req.account.id);
  const s = gmailCooldownLeft(req.account.id) || 60;
  try { enrichWithSenderStats(req.account.id, emails); } catch {}
  res.json({ emails, nextPageToken: null, offline: true, retryAfter: s });
}

// ── Gmail routes ──────────────────────────────────────────────────────────────
app.get("/api/emails", withAuth, async (req, res) => {
  try {
    if (req.account.type === "microsoft") {
      const result = await graph.list(req.graphToken, req.account.email, { q: req.query.q || "in:inbox", pageToken: req.query.pageToken });
      try { enrichWithSenderStats(req.account.id, result.emails || []); } catch {}
      return res.json(result);
    }
    if (req.account.type === "imap") {
      const result = await imap.list(req.account.secret, { q: req.query.q || "in:inbox", pageToken: req.query.pageToken });
      try { enrichWithSenderStats(req.account.id, result.emails || []); } catch {}
      return res.json(result);
    }
    // 50 per page: halves the cold-cache cost of a first load; scrolling pages on.
    if (req.gmailOffline) return gmailOfflineReply(req, res);
    const { q = "in:inbox", maxResults = 50, pageToken } = req.query;
    const wantCount = Math.min(parseInt(maxResults) || 50, 200);
    // IMPORTANT: use messages.list, NOT threads.list. threads.list orders threads by their
    // FIRST message's date, so a long-running conversation whose newest reply is today gets
    // buried past page 1 (and missed entirely). messages.list is sorted by actual message
    // date (internalDate desc), so recent replies always surface. We then dedupe messages
    // into threads, preserving that recency order.
    const syncing = gmailSyncCache(req.account.id, req.gmail);
    syncing.catch(() => {});   // awaited below; never let it go unhandled if list throws first
    const msgsRes = await req.gmail.users.messages.list({
      userId: "me", q, maxResults: wantCount,
      ...(pageToken ? { pageToken } : {}),
    });
    const nextPageToken = msgsRes.data.nextPageToken || null;
    const rawMsgs = msgsRes.data.messages || [];
    if (!rawMsgs.length) return res.json({ emails: [], nextPageToken });
    // Dedupe into unique threads, keeping first (most-recent) occurrence order
    const seenThreads = new Set();
    const threads = [];
    for (const m of rawMsgs) {
      if (!seenThreads.has(m.threadId)) { seenThreads.add(m.threadId); threads.push({ id: m.threadId, latest: m.id }); }
    }

    const metas = await gmailThreadsMeta(req.account.id, req.oauth2, req.gmail,
      threads.map(t => t.id), syncing, threads.map(t => t.latest));
    const emails = gmailMapThreads(req, threads, metas);
    // Re-sort by Gmail internalDate desc (reliable epoch-ms; falls back to Date header parse).
    const out = emails.filter(Boolean).sort((a, b) =>
      (b._sortTs || Date.parse(b.date) || 0) - (a._sortTs || Date.parse(a.date) || 0));
    try { enrichWithSenderStats(req.account.id, out); } catch {}
    res.json({ emails: out, nextPageToken });
  } catch (e) {
    console.error("List emails error:", e.message);
    if (isGmailQuota(e) && req.account?.type === "gmail") {
      if (!gmailCooldownLeft(req.account.id)) gmailNoteQuota(req.account.id);
      return gmailOfflineReply(req, res);
    }
    res.status(500).json({ error: e.message });
  }
});

// Fetch + parse a full Gmail thread — messages, bodies, and attachment metadata.
// Extracted from the /api/emails/:threadId route so the ZIP endpoint can reuse
// the exact same MIME walk instead of re-deriving attachment locations.
// keepInlineData: when true, small inline attachments (no attachmentId — Gmail
// hands back their bytes directly) also get entry._rawB64 stashed so the ZIP
// path can use them without a second round-trip to the Gmail API.
async function gmailGetThread(gmail, threadId, { keepInlineData = false } = {}) {
  const thread = await gmail.users.threads.get({ userId: "me", id: threadId, format: "full" });
  const messages = (thread.data.messages || []).map((msg) => {
    const headers = msg.payload?.headers || [];
    const get = (name) => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || "";

    // Decode a MIME part using the charset declared in its Content-Type header
    // (emails are often windows-1252 / ISO-8859-1, not UTF-8 — decoding as UTF-8 corrupts them to "?").
    function decodePart(part) {
      const buf = Buffer.from(part.body.data, "base64");
      const ctype = (part.headers || []).find(h => h.name.toLowerCase() === "content-type")?.value || "";
      const charset = (ctype.match(/charset=["']?([^;"'\s]+)/i)?.[1] || "utf-8").toLowerCase();
      return iconv.encodingExists(charset) ? iconv.decode(buf, charset) : buf.toString("utf-8");
    }

    let plain = "", html = "";
    const attachments = [];
    // A part is an attachment if it carries a filename or an explicit
    // Content-Disposition: attachment — the same signal Gmail's own web UI uses.
    // This must be checked BEFORE the mimeType-based body checks below, otherwise
    // a text/plain or text/html *file* attachment gets silently merged into the
    // message body instead of showing up as a downloadable attachment.
    function isAttachmentPart(part) {
      if (part.filename && part.filename.trim()) return true;
      const cd = (part.headers || []).find(h => h.name.toLowerCase() === "content-disposition")?.value || "";
      return /attachment/i.test(cd);
    }
    function walk(parts) {
      if (!parts) return;
      for (const part of parts) {
        if (isAttachmentPart(part)) {
          const cdHeader = (part.headers || []).find(h => h.name.toLowerCase() === "content-disposition")?.value || "";
          const fname = cdHeader.match(/filename\*?=["']?(?:UTF-8'')?([^"';\n]+)/i)?.[1]
            || part.filename || `attachment`;
          const bytes = part.body?.size || 0;
          const entry = {
            filename: decodeURIComponent(fname).trim(),
            contentType: part.mimeType || "application/octet-stream",
            size: bytes,
            sizeStr: bytes > 1048576 ? (bytes/1048576).toFixed(1)+' MB' : bytes > 1024 ? (bytes/1024).toFixed(1)+' KB' : bytes+' B',
          };
          if (part.body?.attachmentId) {
            entry.attachmentId = part.body.attachmentId;
          } else if (part.body?.data) {
            // Gmail inlines small attachments' bytes directly with no attachmentId —
            // there's nothing to fetch later, so hand the frontend a ready data URL.
            const b64 = part.body.data.replace(/-/g, '+').replace(/_/g, '/');
            entry.dataUrl = `data:${entry.contentType};base64,${b64}`;
            if (keepInlineData) entry._rawB64 = b64;
          }
          attachments.push(entry);
          continue;
        }
        if (part.body?.data && part.mimeType === "text/plain") plain += decodePart(part);
        else if (part.body?.data && part.mimeType === "text/html") html += decodePart(part);
        else if (part.parts) walk(part.parts);
      }
    }
    if (msg.payload?.body?.data) {
      if (msg.payload.mimeType === "text/html") html = decodePart(msg.payload);
      else plain = decodePart(msg.payload);
    } else {
      walk(msg.payload?.parts);
    }

    // Some senders dump raw HTML into the "plain" part, so strip tags whenever
    // the chosen body still looks like HTML — not only when a plain part is missing.
    const looksHtml = (s) => /<\/?(?:!doctype|html|head|body|table|tr|td|div|p|br|span|a|meta|img)[\s/>]/i.test(s);
    let body = plain;
    if (!body.trim() || looksHtml(body)) {
      const src = html && html.trim() ? html : plain;
      body = htmlToText(src);
    }
    return { id: msg.id, from: get("From"), to: get("To"), cc: get("Cc"), subject: get("Subject"), date: get("Date"), headerMessageId: get("Message-ID"), body: body.trim(), html: (html || "").trim(), attachments };
  });
  return { threadId, _type: 'gmail', messages };
}

app.get("/api/emails/:threadId", withAuth, async (req, res) => {
  try {
    // peek=1 → background prefetch: must not mark the message read (the frontend
    // marks read itself when the user actually opens it).
    const peek = req.query.peek === "1";
    if (req.account.type === "microsoft") {
      return res.json(await graph.getThread(req.graphToken, req.params.threadId, { peek }));
    }
    if (req.account.type === "imap") {
      const folder = req.query.folder || "INBOX";
      return res.json(await imap.getThread(req.account.secret, req.params.threadId, folder, { peek }));
    }
    res.json(await gmailGetThread(req.gmail, req.params.threadId));
  } catch (e) {
    console.error("Get thread error:", e.message);
    if (isGmailQuota(e) && req.account?.type === "gmail") {
      if (!gmailCooldownLeft(req.account.id)) gmailNoteQuota(req.account.id);
      return gmailQuotaReply(res, req.account.id);
    }
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/drafts", withAuth, async (req, res) => {
  try {
    const { threadId, to, subject, body, inReplyTo, references } = req.body;
    if (!body) return res.status(400).json({ error: "body required" });
    if (req.account.type === "microsoft") {
      const id = await graph.saveDraft(req.graphToken, { to, subject, body });
      return res.json({ ok: true, draftId: id });
    }
    if (req.account.type === "imap") {
      await imap.saveDraft(req.account.secret, { to, subject, body, inReplyTo, references });
      return res.json({ ok: true });
    }
    const raw = await buildGmailRaw({ from: req.account.email, to, subject, body, inReplyTo, references });
    const draft = await req.gmail.users.drafts.create({
      userId: "me",
      requestBody: { message: { raw, ...(threadId ? { threadId } : {}) } },
    });
    res.json({ ok: true, draftId: draft.data.id });
  } catch (e) {
    console.error("Save draft error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Sliding-window per-session limiter. Returns true if the call is ALLOWED
// (i.e. still under `max` in the trailing 60s).
function underRate(map, id, max) {
  const now = Date.now(), win = 60_000;
  const times = (map.get(id) || []).filter(t => now - t < win);
  times.push(now);
  map.set(id, times);
  return times.length <= max;
}
const _sendRateMap = new Map();
const _aiRateMap   = new Map();
const checkSendRate = (id) => underRate(_sendRateMap, id, 10);   // sends: 10/min
const checkAIRate   = (id) => underRate(_aiRateMap, id, 30);     // AI calls: 30/min (paid provider APIs)
const _zipRateMap   = new Map();
const checkZipRate  = (id) => underRate(_zipRateMap, id, 6);     // zip downloads: 6/min — most expensive route in the app
const _contactsRateMap = new Map();
const checkContactsRate = (id) => underRate(_contactsRateMap, id, 120); // autocomplete: fires per keystroke burst

// ── Recipient autocomplete ────────────────────────────────────────────────────
// Ranked suggestions from learned contact history, pooled across ALL accounts —
// one person, one address book, and the compose From-selector can change after
// you've started typing.
// Fails SOFT in every path (200 + empty list): a broken autocomplete must never
// raise an error toast while the user is mid-keystroke.
app.get("/api/contacts", withAuth, (req, res) => {
  try {
    if (!checkContactsRate(req.sessionID)) return res.json({ contacts: [] });
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json({ contacts: [] });
    const limit = Math.min(parseInt(req.query.limit) || 8, 20);
    const self = selfEmailSet();
    // Over-fetch by self.size so filtering own addresses can't shrink the page.
    const out = store.searchContacts(q, limit + self.size)
      .filter(c => !self.has(c.email))
      .slice(0, limit);
    let groups = [];
    try { groups = store.searchGroups(q); } catch {}
    res.json({ contacts: out, groups });
  } catch (e) {
    res.json({ contacts: [] });
  }
});

// ── Address book import ───────────────────────────────────────────────────────
// The browser parses the CSV / vCard file and posts plain { name, email } rows,
// in chunks, so no file upload handling is needed here.
app.get("/api/contacts/stats", withAuth, (req, res) => {
  try { res.json(store.contactCounts()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/contacts/import", withAuth, (req, res) => {
  const list = Array.isArray(req.body?.contacts) ? req.body.contacts : null;
  if (!list) return res.status(400).json({ error: "contacts array required" });
  if (list.length > 5000) return res.status(413).json({ error: "Send at most 5000 contacts per request" });
  try { res.json(store.importContacts(list)); }
  catch (e) { console.error("Contacts import error:", e.message); res.status(500).json({ error: e.message }); }
});

// Outlook address book. Normal sign-in deliberately does NOT ask for Contacts.Read:
// adding it to MS_SCOPES would make every existing user's token refresh fail until
// they re-consented. Instead this asks for a Contacts-only token on demand; if the
// user hasn't granted it yet, the client is sent through /auth/microsoft/contacts once.
const MS_CONTACTS_SCOPE = "https://graph.microsoft.com/Contacts.Read offline_access";

app.post("/api/contacts/import/outlook", withAuth, async (req, res) => {
  const accountId = parseInt(req.body?.outlookAccountId);
  const acc = accountId ? store.getAccount(accountId, true) : null;
  if (!acc || acc.type !== "microsoft" || !acc.secret?.refreshToken)
    return res.status(400).json({ error: "Pick a connected Outlook mailbox" });
  let token;
  try {
    const data = await msPost({
      grant_type: "refresh_token",
      client_id: process.env.MICROSOFT_CLIENT_ID,
      ...(process.env.MICROSOFT_CLIENT_SECRET ? { client_secret: process.env.MICROSOFT_CLIENT_SECRET } : {}),
      refresh_token: acc.secret.refreshToken,
      scope: MS_CONTACTS_SCOPE,
    });
    token = data.access_token;
    // Refresh tokens rotate; keep the newest. The access token is left alone — this
    // one is scoped to contacts only and must not replace the mail token.
    if (data.refresh_token) store.updateSecret(acc.id, { ...acc.secret, refreshToken: data.refresh_token }, acc.email);
  } catch (e) {
    // Not granted yet. Microsoft answers a refresh for an un-consented scope with
    // AADSTS70000 ("scopes requested are unauthorized") — seen live — or 65001.
    if (/AADSTS70000|AADSTS65001|consent|invalid_grant|interaction_required|scopes requested are unauthorized/i.test(e.message))
      return res.json({ needsConsent: true, url: "/auth/microsoft/contacts?accountId=" + acc.id });
    console.error("Outlook contacts token error:", e.message);
    return res.status(502).json({ error: "Couldn't get access to Outlook contacts: " + e.message });
  }
  try {
    const people = await graph.listContacts(token);
    const result = store.importContacts(people);
    console.log(`Outlook contacts import (${acc.email}): ${people.length} addresses →`, JSON.stringify(result));
    res.json({ ...result, found: people.length });
  } catch (e) {
    console.error("Outlook contacts import error:", e.message);
    res.status(502).json({ error: "Reading Outlook contacts failed: " + e.message });
  }
});

// One-time consent screen for Contacts.Read. Reuses the registered
// /auth/microsoft/callback redirect URI; the session flag tells the callback
// to restore the previously active mailbox and resume the import.
app.get("/auth/microsoft/contacts", (req, res) => {
  const acc = store.getAccount(parseInt(req.query.accountId));
  if (!acc || acc.type !== "microsoft") return res.redirect("/?error=" + encodeURIComponent("Outlook mailbox not found"));
  const redirectUri = process.env.MICROSOFT_REDIRECT_URI || localOrigin() + "/auth/microsoft/callback";
  const pkce = generatePkcePair();
  req.session.msPkceVerifier = pkce.verifier;
  req.session.msContactsImport = { accountId: acc.id, prevActiveId: store.listAccounts().find(a => a.active)?.id || null };
  const params = new URLSearchParams({
    client_id: process.env.MICROSOFT_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: MS_SCOPES + " https://graph.microsoft.com/Contacts.Read",
    response_mode: "query",
    login_hint: acc.email,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  });
  res.redirect(MS_TENANT_URL + "/authorize?" + params.toString());
});

// ── Contact groups ────────────────────────────────────────────────────────────
function groupMembersFromBody(body) {
  return Array.isArray(body?.members) ? body.members.slice(0, 2000) : [];
}
app.get("/api/contact-groups", withAuth, (req, res) => {
  try { res.json({ groups: store.listGroups() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/contact-groups", withAuth, (req, res) => {
  try { res.json({ group: store.saveGroup(null, req.body?.name, groupMembersFromBody(req.body)) }); }
  catch (e) { res.status(e.code === "duplicate" || e.code === "invalid" ? 400 : 500).json({ error: e.message }); }
});
app.put("/api/contact-groups/:id", withAuth, (req, res) => {
  try { res.json({ group: store.saveGroup(parseInt(req.params.id), req.body?.name, groupMembersFromBody(req.body)) }); }
  catch (e) { res.status(e.code === "missing" ? 404 : e.code ? 400 : 500).json({ error: e.message }); }
});
app.delete("/api/contact-groups/:id", withAuth, (req, res) => {
  try { store.deleteGroup(parseInt(req.params.id)); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/send", withAuth, async (req, res) => {
  if (!checkSendRate(req.sessionID))
    return res.status(429).json({ error: "Sending too fast — wait a minute before sending again" });
  try {
    const { threadId, to, cc, bcc, subject, body, html, inReplyTo, references, attachments } = req.body;
    if (!to) return res.status(400).json({ error: "recipient required" });
    console.log(`send: request received, account=${req.account.type}`);

    // Sending to someone is the strongest "this sender matters to me" signal —
    // feeds the relationship score used for inbox priority ranking.
    // sender_replies deliberately stays To-ONLY: inbox priority ranking is
    // calibrated against it and must not shift. Only `contacts` gains CC/BCC.
    try {
      const self = selfEmailSet(), ts = Date.now();
      splitAddrList(to).map(extractEmail).filter(Boolean)
        .forEach(addr => store.recordSenderReply(req.account.id, addr));
      recordContacts(req.account.id, [to, cc, bcc], { sent: 1, ts, self });
    } catch {}

    if (req.account.type === "microsoft") {
      await graph.send(req.graphToken, { to, cc, bcc, subject, body, html, inReplyTo, attachments });
      return res.json({ ok: true });
    }
    if (req.account.type === "imap") {
      const id = await imap.send(req.account.secret, { to, cc, bcc, subject, body, html, inReplyTo, references, attachments });
      return res.json({ ok: true, id });
    }
    // Gmail — use MailComposer to support attachments + HTML
    const raw = await buildGmailRaw({
      from: req.account.email,
      to, cc, bcc, subject, body, html, inReplyTo, references, attachments,
    });
    const sent = await req.gmail.users.messages.send({
      userId: "me",
      requestBody: { raw, ...(threadId ? { threadId } : {}) },
    });
    res.json({ ok: true, id: sent.data.id });
  } catch (e) {
    console.error("Send error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Thread actions (require gmail.modify scope) ───────────────────────────────
async function modifyThread(req, addLabelIds = [], removeLabelIds = []) {
  return req.gmail.users.threads.modify({
    userId: "me", id: req.params.id,
    requestBody: { addLabelIds, removeLabelIds },
  });
}

app.post("/api/threads/:id/archive", withAuth, async (req, res) => {
  try {
    if (req.account.type === "microsoft") { await graph.archive(req.graphToken, req.params.id); return res.json({ ok: true }); }
    if (req.account.type === "imap") { await imap.archive(req.account.secret, req.params.id, req.body?.folder || "INBOX"); return res.json({ ok: true }); }
    await modifyThread(req, [], ["INBOX"]); res.json({ ok: true });
  } catch (e) { console.error("Archive error:", e.message); res.status(500).json({ error: e.message }); }
});

app.post("/api/threads/:id/read", withAuth, async (req, res) => {
  try {
    const read = req.body?.read !== false;
    if (req.account.type === "microsoft") { await graph.setRead(req.graphToken, req.params.id, read); return res.json({ ok: true, read }); }
    if (req.account.type === "imap") { await imap.setRead(req.account.secret, req.params.id, read, req.body?.folder || "INBOX"); return res.json({ ok: true, read }); }
    await modifyThread(req, read ? [] : ["UNREAD"], read ? ["UNREAD"] : []);
    res.json({ ok: true, read });
  } catch (e) { console.error("Read toggle error:", e.message); res.status(500).json({ error: e.message }); }
});

app.post("/api/threads/:id/star", withAuth, async (req, res) => {
  try {
    const star = req.body?.star !== false;
    if (req.account.type === "microsoft") { await graph.setStar(req.graphToken, req.params.id, star); return res.json({ ok: true, star }); }
    if (req.account.type === "imap") { await imap.setStar(req.account.secret, req.params.id, star, req.body?.folder || "INBOX"); return res.json({ ok: true, star }); }
    await modifyThread(req, star ? ["STARRED"] : [], star ? [] : ["STARRED"]);
    res.json({ ok: true, star });
  } catch (e) { console.error("Star toggle error:", e.message); res.status(500).json({ error: e.message }); }
});

app.post("/api/threads/:id/trash", withAuth, async (req, res) => {
  try {
    if (req.account.type === "microsoft") { await graph.trash(req.graphToken, req.params.id); return res.json({ ok: true }); }
    if (req.account.type === "imap") { await imap.trash(req.account.secret, req.params.id, req.body?.folder || "INBOX"); return res.json({ ok: true }); }
    await req.gmail.users.threads.trash({ userId: "me", id: req.params.id }); res.json({ ok: true });
  } catch (e) { console.error("Trash error:", e.message); res.status(500).json({ error: e.message }); }
});

// ── Mark all as read in current folder ───────────────────────────────────────
app.post("/api/mark-all-read", withAuth, async (req, res) => {
  try {
    const { q = 'in:inbox', folder = 'INBOX' } = req.body;
    if (req.account.type === "microsoft") {
      const gf = /in:sent/i.test(q) ? 'sentitems'
               : /in:trash/i.test(q) ? 'deleteditems'
               : /in:spam/i.test(q)  ? 'junkemail'
               : /in:drafts/i.test(q) ? 'drafts'
               : /in:archive/i.test(q) ? 'archive'
               : 'inbox';
      const result = await graph.markAllRead(req.graphToken, gf);
      return res.json({ ok: true, ...result });
    }
    if (req.account.type === "imap") {
      const result = await imap.markAllRead(req.account.secret, folder);
      return res.json({ ok: true, ...result });
    }
    // Gmail
    const msgs = await req.gmail.users.messages.list({ userId: 'me', q: q + ' is:unread', maxResults: 500 });
    const ids = (msgs.data.messages || []).map(m => m.id);
    if (ids.length) {
      await req.gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids, removeLabelIds: ['UNREAD'] } });
    }
    res.json({ ok: true, count: ids.length });
  } catch (e) {
    console.error("Mark all read error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Empty Trash — permanently delete all messages in trash ────────────────────
app.post("/api/empty-trash", withAuth, async (req, res) => {
  try {
    if (req.account.type === "microsoft") {
      const result = await graph.emptyTrash(req.graphToken);
      return res.json({ ok: true, ...result });
    }
    if (req.account.type === "imap") {
      const result = await imap.emptyTrash(req.account.secret);
      return res.json({ ok: true, ...result });
    }
    // Gmail: permanent deletion needs full-mailbox access, which Mailmind doesn't ask
    // for (Gmail empties the Bin by itself after 30 days).
    if (req.account.type === "gmail") {
      return res.status(400).json({ error: "Gmail doesn't allow Mailmind to permanently delete mail. Gmail empties the Bin automatically after 30 days, or you can empty it now at mail.google.com." });
    }
    let total = 0, pageToken;
    do {
      const result = await req.gmail.users.messages.list({
        userId: 'me', q: 'in:trash', maxResults: 500,
        ...(pageToken ? { pageToken } : {})
      });
      const ids = (result.data.messages || []).map(m => m.id);
      if (ids.length) {
        await req.gmail.users.messages.batchDelete({ userId: 'me', requestBody: { ids } });
        total += ids.length;
      }
      pageToken = result.data.nextPageToken;
    } while (pageToken);
    res.json({ ok: true, count: total });
  } catch (e) {
    console.error("Empty trash error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Attachment helpers — shared by preview, download, and ZIP routes ─────────
const MAX_PREVIEW_BYTES = 25  * 1024 * 1024;   // reject inline preview above this size
const MAX_ZIP_BYTES     = 100 * 1024 * 1024;   // total uncompressed input for a zip
const MAX_ZIP_COUNT     = 60;                  // max attachments in one zip

// Types we're willing to hand a browser with Content-Disposition: inline.
// Deliberately excludes image/svg+xml and text/html — both execute script
// when navigated to same-origin, so they always force a download instead.
const INLINE_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "application/pdf",
]);
const INLINE_TEXT_EXT = /\.(txt|log|md|csv|tsv|json|xml|ya?ml|ini|conf|diff|patch|sql|css|js|ts|py|java|c|h|cpp|cs|go|rs|rb|php|sh)$/i;

function isInlineable(contentType, filename) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (INLINE_TYPES.has(ct)) return true;
  if (ct.startsWith("text/") && ct !== "text/html") return true;
  if (INLINE_TEXT_EXT.test(String(filename || ""))) return true;
  return false;
}

// Strip path separators / drive letters / control chars from an attachment
// filename before it's used as a zip entry name or Content-Disposition value —
// attachment filenames are 100% attacker-controlled (they come from the raw
// MIME message), so this is a security boundary, not cosmetic.
function sanitizeFilename(name) {
  var n = String(name || "attachment");
  // Strip control characters without embedding raw/escaped control bytes in source.
  n = n.split("").filter(function (c) { var code = c.charCodeAt(0); return code >= 32 && code !== 127; }).join("").trim();
  n = n.split("\\").join("/");           // normalize Windows-style separators
  n = n.replace(/^[a-zA-Z]:/, "");       // strip a leading Windows drive letter (C:...)
  n = path.basename(n);                 // drops any directory component, incl. ../
  while (n.startsWith(".")) n = n.slice(1);
  if (!n) n = "attachment";
  return n.slice(0, 200);
}

// RFC 5987 Content-Disposition — ASCII fallback + UTF-8 percent-encoded form,
// so filenames with non-ASCII characters still round-trip correctly.
function contentDisposition(filename, type) {
  const safe = sanitizeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

// Given a name and a Set/Map of names already used in this zip, return a
// collision-free entry name ("report.pdf" -> "report (2).pdf" on repeat).
function uniqueEntryName(used, rawName) {
  const safe = sanitizeFilename(rawName);
  if (!used.has(safe)) { used.add(safe); return safe; }
  const dot = safe.lastIndexOf(".");
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext  = dot > 0 ? safe.slice(dot) : "";
  let n = 2, candidate;
  do { candidate = `${base} (${n})${ext}`; n++; } while (used.has(candidate));
  used.add(candidate);
  return candidate;
}

// The one place attachment response headers get set — preview and download
// both funnel through here so header logic can't drift between routes.
// Never echoes a client-supplied Content-Type; `inline` is only honoured when
// the server itself classifies the type as safe to render same-origin.
function sendAttachment(res, att, { inline } = {}) {
  const ct = String(att.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
  const safeInline = !!inline && isInlineable(ct, att.filename);
  res.setHeader("Content-Type", safeInline ? ct : "application/octet-stream");
  res.setHeader("Content-Disposition", contentDisposition(att.filename, safeInline ? "inline" : "attachment"));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=300");
  res.send(att.content);
}

// Fetch every attachment on a thread in one pass, regardless of provider.
// Used by the ZIP endpoint — never called per-attachment.
async function collectThreadAttachments(req, threadId, folder) {
  if (req.account.type === "imap") {
    return imap.getAllAttachments(req.account.secret, threadId, folder || "INBOX");
  }
  if (req.account.type === "microsoft") {
    return graph.getThreadAttachments(req.graphToken, threadId);
  }
  // Gmail — reuse the inline bytes captured by gmailGetThread when present,
  // otherwise fetch the attachment by id (one call per non-inline attachment).
  const thread = await gmailGetThread(req.gmail, threadId, { keepInlineData: true });
  const out = [];
  for (const msg of thread.messages) {
    for (const a of msg.attachments) {
      if (a._rawB64) {
        out.push({ filename: a.filename, contentType: a.contentType, size: a.size, content: Buffer.from(a._rawB64, "base64") });
      } else if (a.attachmentId) {
        const att = await req.gmail.users.messages.attachments.get({ userId: "me", messageId: msg.id, id: a.attachmentId });
        out.push({ filename: a.filename, contentType: a.contentType, size: a.size, content: Buffer.from(att.data.data, "base64") });
      }
    }
  }
  return out;
}

// ── Attachment download / preview ─────────────────────────────────────────────
// All three routes accept ?disposition=inline|attachment (default attachment).
// inline is only honoured when sendAttachment()'s own type whitelist allows it —
// the query param can request inline, but never dictates the actual Content-Type.
// IMAP: GET /api/attachments/imap/:uid/:idx?folder=Sent&disposition=inline
app.get("/api/attachments/imap/:uid/:idx", withAuth, async (req, res) => {
  try {
    if (req.account.type !== "imap") return res.status(400).json({ error: "imap accounts only" });
    const folder = req.query.folder || "INBOX";
    const inline = req.query.disposition === "inline";
    const att = await imap.getAttachment(req.account.secret, req.params.uid, req.params.idx, folder);
    if (inline && att.content && att.content.length > MAX_PREVIEW_BYTES)
      return res.status(413).json({ error: "Attachment too large to preview — download instead" });
    sendAttachment(res, att, { inline });
  } catch (e) { console.error("Attachment error:", e.message); res.status(500).json({ error: e.message }); }
});

// Gmail: GET /api/attachments/gmail/:msgId/:attId?disposition=inline
app.get("/api/attachments/gmail/:msgId/:attId", withAuth, async (req, res) => {
  try {
    if (req.account.type !== "gmail") return res.status(400).json({ error: "gmail accounts only" });
    const inline = req.query.disposition === "inline";
    const att = await req.gmail.users.messages.attachments.get({
      userId: "me", messageId: req.params.msgId, id: req.params.attId,
    });
    const buf = Buffer.from(att.data.data, "base64");
    if (inline && buf.length > MAX_PREVIEW_BYTES)
      return res.status(413).json({ error: "Attachment too large to preview — download instead" });
    // filename/contentType only ever come from our own query string as a display
    // hint (the frontend fills them from the thread it already fetched) — never
    // trusted as the actual Content-Type; sendAttachment re-derives that itself.
    sendAttachment(res, { filename: req.query.filename || "attachment", contentType: req.query.contentType, content: buf }, { inline });
  } catch (e) { console.error("Gmail attachment error:", e.message); res.status(500).json({ error: e.message }); }
});

// Microsoft: GET /api/attachments/microsoft/:msgId/:attId?disposition=inline
app.get("/api/attachments/microsoft/:msgId/:attId", withAuth, async (req, res) => {
  try {
    if (req.account.type !== "microsoft") return res.status(400).json({ error: "microsoft accounts only" });
    const inline = req.query.disposition === "inline";
    const att = await graph.getAttachment(req.graphToken, req.params.msgId, req.params.attId);
    if (inline && att.content && att.content.length > MAX_PREVIEW_BYTES)
      return res.status(413).json({ error: "Attachment too large to preview — download instead" });
    sendAttachment(res, { filename: req.query.filename || att.filename, contentType: att.contentType, content: att.content }, { inline });
  } catch (e) { console.error("MS attachment error:", e.message); res.status(500).json({ error: e.message }); }
});

// ── Attachment download-all — one ZIP per thread ──────────────────────────────
// GET /api/attachments/zip/:threadId?accountId=&folder=&name=
// Thread-scoped and re-derives the attachment list server-side (via
// collectThreadAttachments) rather than trusting a client-supplied list —
// keeps the endpoint from being usable to enumerate arbitrary attachment ids.
app.get("/api/attachments/zip/:threadId", withAuth, async (req, res) => {
  if (!checkZipRate(req.sessionID))
    return res.status(429).json({ error: "Too many downloads — wait a minute and try again" });
  try {
    const items = await collectThreadAttachments(req, req.params.threadId, req.query.folder);
    if (!items.length) return res.status(404).json({ error: "No attachments in this thread" });
    if (items.length > MAX_ZIP_COUNT)
      return res.status(413).json({ error: `Too many attachments to zip (${items.length} > ${MAX_ZIP_COUNT})` });
    const totalBytes = items.reduce((n, it) => n + (it.content?.length || 0), 0);
    if (totalBytes > MAX_ZIP_BYTES)
      return res.status(413).json({ error: "Attachments too large to zip (over 100 MB total)" });

    const zipName = sanitizeFilename((req.query.name || "attachments") + ".zip");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", contentDisposition(zipName, "attachment"));
    res.setHeader("X-Content-Type-Options", "nosniff");

    const zip = archiver("zip", { zlib: { level: 6 } });   // 9 wastes CPU on already-compressed pdf/jpg
    zip.on("error", (e) => {
      console.error("Zip build error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message }); else res.destroy();
    });
    res.on("close", () => { try { zip.destroy(); } catch {} });   // client aborted mid-stream
    zip.pipe(res);
    const used = new Set();
    for (const it of items) zip.append(it.content, { name: uniqueEntryName(used, it.filename) });
    await zip.finalize();
  } catch (e) {
    console.error("Zip attachments error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ── Clear AI cache ────────────────────────────────────────────────────────────
app.post("/api/cache/clear", withAuth, (req, res) => {
  try { store.clearCache(); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AI: batch inbox classification (topic category + action label) ────────────
// The client sends only the emails its own regex classifiers are uncertain about.
// Each is cached by (account, message id) for 7 days — the v2 cache holds BOTH
// labels; a stored null means "the model declined, don't re-ask this week".
app.post("/api/classify-batch", withAuth, async (req, res) => {
  if (!checkAIRate(req.sessionID))
    return res.status(429).json({ error: "Too many AI requests — wait a minute and try again" });
  try {
    const { items, model, provider, apiKey } = req.body;
    if (!Array.isArray(items) || !items.length) return res.json({ categories: {}, actions: {} });

    // Everything downstream is keyed by a COMPOSITE `acct:id`, not the bare message
    // id: IMAP uids are small integers that collide across accounts, so in all-mail
    // view two accounts can share id "5". Bare-id keying would make them poison each
    // other's label — in the response, in the cache, and even in the AI prompt (the
    // model would see two items both called "5"). The composite key is unique.
    const keyOf = (it) => `${it.acct || "-"}:${it.id}`;
    const categories = {}, actions = {};
    const uncached = [];
    for (const it of items.slice(0, 100)) {
      if (!it || !it.id) continue;
      const key = keyOf(it);
      // v2 cache holds both labels, account-scoped. A hit fully resolves the item.
      const hit = store.getCache(`aiv2:${key}`);
      if (hit && typeof hit === "object") {
        if (hit.c) categories[key] = hit.c;
        if (hit.a) actions[key] = hit.a;
        continue;
      }
      // Legacy read-compat: a v1 topic-only entry (bare-id keyed) still supplies the
      // category so existing users don't re-pay for it. Read-only — nothing writes aicat:.
      const legacy = store.getCache(`aicat:${it.id}`);
      if (legacy && typeof legacy === "string") categories[key] = legacy;
      uncached.push({ ...it, _key: key });
    }

    if (uncached.length) {
      // Chunk at 25: Anthropic's shared max_tokens (2048) truncates larger two-field
      // responses, and a truncated chunk is lost entirely (JSON.parse throws). Cap is
      // 100 items → at most 4 chunks. Run two at a time so they don't fully serialize.
      const CHUNK = 25;
      const chunks = [];
      for (let i = 0; i < uncached.length; i += CHUNK) chunks.push(uncached.slice(i, i + CHUNK));
      const runChunk = async (chunk) => {
        // classifyBatch sends _key to the model as the id, so results come back keyed
        // by the same unique composite — no cross-account ambiguity.
        const results = await classifyBatch(chunk, { provider, model, apiKey });
        const byKey = new Map(results.map(r => [r.id, r]));
        for (const it of chunk) {
          const r = byKey.get(it._key);
          if (r) {
            if (r.category) categories[it._key] = r.category;
            if (r.action)   actions[it._key]   = r.action;
          }
          // Cache both labels — or negative-cache a dropped item so it isn't re-sent
          // every load forever — preserving any legacy category we already resolved.
          store.setCache(`aiv2:${it._key}`, {
            c: (r && r.category) || categories[it._key] || null,
            a: (r && r.action)   || actions[it._key]   || null,
          });
        }
      };
      // Concurrency 2. allSettled so one truncated/failed chunk doesn't sink the rest;
      // a thrown chunk simply isn't cached and will be retried next load.
      for (let i = 0; i < chunks.length; i += 2) {
        await Promise.allSettled(chunks.slice(i, i + 2).map(runChunk));
      }
    }
    res.json({ categories, actions });
  } catch (e) {
    console.error("Classify-batch error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── AI: full analysis ──────────────────────────────────────────────────────────
app.post("/api/analyze", withAuth, async (req, res) => {
  if (!checkAIRate(req.sessionID))
    return res.status(429).json({ error: "Too many AI requests — wait a minute and try again" });
  try {
    let { emailText, messages, tone = "professional", mode = "full", model, provider, apiKey } = req.body;

    // Build structured thread context — prefer messages array; fall back to flat emailText
    let threadContext;
    if (messages && messages.length) {
      threadContext = formatThreadContext(messages);
    } else if (emailText) {
      threadContext = emailText;
    } else {
      return res.status(400).json({ error: "emailText or messages required" });
    }

    // Trim to ~10 000 chars keeping the most recent content (tail) for context window
    if (threadContext.length > 10000)
      threadContext = "[…earlier messages truncated…]\n\n" + threadContext.slice(-10000);

    // Cache full analyses — keyed on content+tone+provider so different settings get different cache entries
    const cacheKey = mode === "full"
      ? crypto.createHash("sha256").update(`v2|full|${tone}|${provider||DEFAULT_PROVIDER}|${model||DEFAULT_MODEL}|${threadContext}`).digest("hex")
      : null;
    if (cacheKey) {
      const hit = store.getCache(cacheKey);
      if (hit) return res.json({ ...hit, cached: true });
    }

    // mode=reply: compose AI Draft — plain text, no JSON mode
    if (mode === "reply") {
      const replyPrompt = `Draft a complete, ${tone} reply to the LAST message in this thread. Be direct and concise.\n\nTHREAD:\n${threadContext}\n\nReturn ONLY the reply text — no subject line, no preamble, no JSON.`;
      const text = await callAIText(replyPrompt, { provider, model, apiKey });
      return res.json({ reply: text.trim() });
    }

    // mode=full: structured analysis via native JSON mode
    const text = await callAnalysis(threadContext, { provider, model, apiKey, tone });
    let parsed;
    try {
      // JSON mode providers return pure JSON; older/fallback paths may still wrap in fences
      parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || text);
    } catch(e) {
      throw new Error("AI did not return valid JSON. Response: " + text.slice(0, 200));
    }
    if (cacheKey) store.setCache(cacheKey, parsed);
    res.json(parsed);
  } catch (e) {
    console.error("Analyze error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── AI: streaming reply (SSE) ─────────────────────────────────────────────────
// Emits:  data: {"chunk":"text"}\n\n  …  data: {"done":true}\n\n
app.post("/api/reply/stream", withAuth, async (req, res) => {
  if (!checkAIRate(req.sessionID))
    return res.status(429).json({ error: "Too many AI requests — wait a minute and try again" });
  const { messages, emailText, tone = "professional", model, provider, apiKey } = req.body;
  const threadContext = messages && messages.length
    ? formatThreadContext(messages) : (emailText || "");
  if (!threadContext) return res.status(400).json({ error: "messages or emailText required" });
  await streamReplyToRes(threadContext, { provider, model, apiKey, tone }, res);
});

// ── AI: suggest reply (user describes intent, streamed) ────────────────────────
app.post("/api/suggest-reply", withAuth, async (req, res) => {
  if (!checkAIRate(req.sessionID))
    return res.status(429).json({ error: "Too many AI requests — wait a minute and try again" });
  const { messages, emailText, instruction, tone, model, provider, apiKey } = req.body;
  if (!instruction) return res.status(400).json({ error: "instruction required" });
  const threadContext = messages?.length ? formatThreadContext(messages) : (emailText || "");
  // Build a custom prompt that includes the user's instruction
  const customPrompt = `You are drafting an email reply on behalf of the Mailmind user (the RECIPIENT of this thread).

THREAD (chronological — reply to the LAST message):
${threadContext}

User's specific instruction for the reply: "${instruction}"

REQUIREMENTS:
- Follow the user's instruction exactly
- Write FROM the user TO the sender of the last message
- Do NOT echo or restate what the sender said
- Do NOT open with filler phrases ("Thank you for your email", etc.)
- Tone: natural and direct; honour the instruction's implied register
- End with a natural sign-off; do NOT include a name

Return ONLY the email body text. No subject line. No preamble.`;
  // Reuse the streaming infrastructure but inject the custom prompt
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();
  let finished = false;  // one-shot guard against write-after-end (see streamReplyToRes)
  const emit  = t => { if (!finished) res.write(`data: ${JSON.stringify({ chunk: t })}\n\n`); };
  const done  = () => { if (finished) return; finished = true; res.write(`data: ${JSON.stringify({ done: true })}\n\n`); res.end(); };
  const error = e => { if (finished) return; finished = true; res.write(`data: ${JSON.stringify({ error: e })}\n\n`);  res.end(); };
  const p = ((provider || DEFAULT_PROVIDER)).toLowerCase();
  const m = resolveModel(p, model);
  const key = apiKey;
  try {
    if (p === "anthropic") {
      await _streamAnthropic(customPrompt, { apiKey: resolveKey(p, key), model: m }, emit, done, error);
    } else if (p === "gemini") {
      await _streamGemini(customPrompt, { apiKey: resolveKey(p, key), model: m }, emit, done, error);
    } else {
      const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
      await _streamOpenAI(customPrompt, { ...h, key: resolveKey(p, key), model: m }, emit, done, error);
    }
  } catch(e) { error(e.message); }
});

// ── AI: quick reply chips ─────────────────────────────────────────────────────
app.post("/api/quick-replies", withAuth, async (req, res) => {
  if (!checkAIRate(req.sessionID))
    return res.status(429).json({ error: "Too many AI requests — wait a minute and try again" });
  try {
    const { messages, emailText, model, provider, apiKey } = req.body;
    const threadContext = messages && messages.length
      ? formatThreadContext(messages) : (emailText || "");
    if (!threadContext) return res.status(400).json({ error: "messages or emailText required" });
    const chips = await getQuickReplies(threadContext, { provider, model, apiKey });
    res.json({ chips });
  } catch(e) {
    console.error("Quick replies error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── AI: test key + model ───────────────────────────────────────────────────────
app.post("/api/test-ai", withAuth, async (req, res) => {
  const { provider = "groq", model, apiKey } = req.body;
  const p = provider.toLowerCase();
  const m = resolveModel(p, model);
  const key = apiKey?.trim() || process.env[{ openai:"OPENAI_API_KEY", mistral:"MISTRAL_API_KEY", groq:"GROQ_API_KEY", anthropic:"ANTHROPIC_API_KEY", gemini:"GEMINI_API_KEY" }[p] || "GROQ_API_KEY"];
  if (!key) return res.json({ ok: false, error: "No API key provided." });
  try {
    const ping = "Reply with exactly: OK";
    let result = "";
    if (p === "gemini") {
      const body = JSON.stringify({
        contents: [{ parts: [{ text: ping }] }],
        generationConfig: { maxOutputTokens: 1024, ..._geminiGen(m, 0) },
      });
      try {
        result = await new Promise((resolve, reject) => {
          const req2 = require("https").request({
            hostname: "generativelanguage.googleapis.com",
            path: `/v1beta/models/${m}:generateContent?key=${key}`,
            method: "POST",
            headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
          }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
            try {
              const j = JSON.parse(d);
              if (j.error) return reject(new Error(j.error.message || JSON.stringify(j.error)));
              resolve(j.candidates?.[0]?.content?.parts?.[0]?.text || "OK");
            } catch(e) { reject(new Error("Parse error: " + d.slice(0, 200))); }
          }); });
          req2.on("error", reject); req2.write(body); req2.end();
        });
      } catch (e) {
        // Model not found / unsupported → fetch live list so the user knows what works
        if (/not found|not supported|ListModels/i.test(e.message)) {
          try {
            const avail = await new Promise((resolve, reject) => {
              require("https").get(
                `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`,
                r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
                  try {
                    const j = JSON.parse(d);
                    if (j.error) return reject(new Error(j.error.message));
                    const names = (j.models || [])
                      .filter(mm => (mm.supportedGenerationMethods || []).includes("generateContent"))
                      .map(mm => (mm.name || "").replace("models/", ""))
                      .filter(n => /gemini/i.test(n) && !/embedding|aqa/i.test(n));
                    resolve(names);
                  } catch (pe) { reject(pe); }
                }); }
              ).on("error", reject);
            });
            return res.json({ ok: false, error: `Model "${m}" not available for your key.`, availableModels: avail });
          } catch (le) { /* fall through to generic error */ }
        }
        throw e;
      }
    } else if (p === "anthropic") {
      const body = JSON.stringify({ model: m, max_tokens: 1024, ..._anthropicGen(m, 0), messages: [{ role:"user", content: ping }] });
      result = await new Promise((resolve, reject) => {
        const req2 = require("https").request({
          hostname: "api.anthropic.com", path: "/v1/messages", method: "POST",
          headers: _anthropicHeaders(m, key, body),
        }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
          try { const j = JSON.parse(d); if (j.error) return reject(new Error(j.error.message)); resolve(_anthropicText(j) || "OK"); }
          catch(e) { reject(e.passThrough ? e : new Error("Parse: " + d.slice(0,200))); }
        }); });
        req2.setTimeout(30000, () => { req2.destroy(); reject(new Error("Request timed out — check your internet connection")); });
        req2.on("error", reject); req2.write(body); req2.end();
      });
    } else {
      const h = OPENAI_HOSTS[p] || OPENAI_HOSTS.groq;
      const body = JSON.stringify({ model: m, ..._oaGen(m, 0, 10), messages: [{ role:"user", content: ping }] });
      result = await new Promise((resolve, reject) => {
        const req2 = require("https").request({
          hostname: h.hostname, path: h.path, method: "POST",
          headers: { "Content-Type":"application/json","Authorization":"Bearer "+key,"Content-Length":Buffer.byteLength(body) },
        }, r => { let d = ""; r.on("data", c => d += c); r.on("end", () => {
          try { const j = JSON.parse(d); if (j.error) return reject(new Error(j.error.message||JSON.stringify(j.error))); resolve(j.choices?.[0]?.message?.content || "OK"); }
          catch(e) { reject(new Error("Parse: " + d.slice(0,200))); }
        }); });
        req2.setTimeout(15000, () => { req2.destroy(); reject(new Error("Request timed out — check your internet connection")); });
        req2.on("error", reject); req2.write(body); req2.end();
      });
    }
    // Key verified working → persist it (encrypted) so it survives browser/cache clears
    // and works on any device. Only saves a real user-supplied key, not the .env fallback.
    if (apiKey && apiKey.trim()) {
      try { store.saveAISettings({ provider: p, model: m, apiKey: apiKey.trim() }); } catch {}
    }
    res.json({ ok: true, model: m, response: (result || "").trim().slice(0, 80), saved: !!(apiKey && apiKey.trim()) });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Fetch available models from a provider's API ─────────────────────────────
// Returns { models: [{id, name}] } using the saved API key for that provider.
function httpsGetJson(hostname, path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: 'GET', headers }, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(new Error('Parse error: ' + d.slice(0,200))); } });
    });
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Timeout')); });
    req.on('error', reject);
    req.end();
  });
}

app.get('/api/models/:provider', withAuth, async (req, res) => {
  const p = req.params.provider.toLowerCase();
  const settings = store.getAISettings();
  const apiKey = settings.keys[p];
  if (!apiKey) return res.status(400).json({ error: 'No API key saved for ' + p + ' — save and test a key first' });

  try {
    let models = [];
    if (p === 'groq') {
      const data = await httpsGetJson('api.groq.com', '/openai/v1/models', { Authorization: 'Bearer ' + apiKey });
      models = (data.data || [])
        .filter(m => !/whisper|tts|orpheus|compound|guard|safeguard|tool|vision|embed|allam/i.test(m.id) && !/-[23]b/i.test(m.id))
        .sort((a, b) => (b.created || 0) - (a.created || 0))
        .map(m => ({ id: m.id, name: m.id }));
    } else if (p === 'openai') {
      const data = await httpsGetJson('api.openai.com', '/v1/models', { Authorization: 'Bearer ' + apiKey });
      models = (data.data || [])
        .filter(m => /^(gpt-|o\d|chatgpt)/.test(m.id) && !/realtime|audio|vision|instruct|search|preview.*\d{4}-\d{2}-\d{2}/i.test(m.id))
        .sort((a, b) => (b.created || 0) - (a.created || 0))
        .map(m => ({ id: m.id, name: m.id }));
    } else if (p === 'anthropic') {
      const data = await httpsGetJson('api.anthropic.com', '/v1/models', {
        'x-api-key': apiKey, 'anthropic-version': '2023-06-01',
      });
      models = (data.data || []).map(m => ({ id: m.id, name: m.display_name || m.id }));
    } else if (p === 'gemini') {
      const data = await httpsGetJson('generativelanguage.googleapis.com', '/v1beta/models?key=' + apiKey, {});
      models = (data.models || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => ({ id: m.name.replace('models/', ''), name: m.displayName || m.name.replace('models/', '') }));
    } else if (p === 'mistral') {
      const data = await httpsGetJson('api.mistral.ai', '/v1/models', { Authorization: 'Bearer ' + apiKey });
      models = (data.data || [])
        .filter(m => !m.capabilities || m.capabilities.completion_chat !== false)
        .map(m => ({ id: m.id, name: m.id }));
    } else {
      return res.status(400).json({ error: 'Unknown provider' });
    }
    res.json({ models });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── AI settings: load (keys masked) / save ─────────────────────────────────────
app.get("/api/ai-settings", withAuth, (req, res) => {
  try {
    const s = store.getAISettings();
    // Never return raw keys to the client — only which providers have one saved,
    // plus a masked preview for display.
    const keyInfo = {};
    for (const [prov, k] of Object.entries(s.keys || {})) {
      keyInfo[prov] = { present: !!k, masked: k ? "••••••••" + String(k).slice(-4) : "" };
    }
    res.json({ provider: s.provider || null, models: s.models || {}, keys: keyInfo });
  } catch (e) { res.json({ provider: null, models: {}, keys: {} }); }
});

app.post("/api/ai-settings", withAuth, (req, res) => {
  try {
    const { provider, model, apiKey } = req.body || {};
    const saved = store.saveAISettings({
      provider: provider ? provider.toLowerCase() : undefined,
      model: model || undefined,
      apiKey: (apiKey && apiKey.trim()) ? apiKey.trim() : undefined,
    });
    res.json({ ok: true, provider: saved.provider, models: saved.models });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// Express error-handling middleware (must be last, 4 args). Catches sync throws in routes
// ── Telemetry ingest (NSSM deployment only — disabled on desktop builds) ─────
// Enable by setting MAILMIND_ENABLE_TELEMETRY=true in the NSSM server's .env.
// Payload: { install_uuid, app_version, os, locale, ts } — no email, no name.
// Country is derived from the Cloudflare CF-IPCountry header; the IP itself is
// never stored. Rate-limited to one upsert per UUID per 24 h.
if (process.env.MAILMIND_ENABLE_TELEMETRY === 'true') {
  app.post('/api/telemetry/ping', express.json({ limit: '1kb' }), (req, res) => {
    try {
      const { install_uuid, app_version, os, locale } = req.body || {};
      if (!install_uuid || typeof install_uuid !== 'string' || !/^[0-9a-f]{64}$/.test(install_uuid))
        return res.sendStatus(400);
      const country = ((req.headers['cf-ipcountry'] || 'XX') + '').slice(0, 2).toUpperCase();
      store.telemetryPing({ install_uuid, app_version, os, locale, country });
      res.sendStatus(204);
    } catch (e) {
      console.error('telemetry ping error:', e.message);
      res.sendStatus(500);
    }
  });

  // Read-only stats — protected by MAILMIND_ADMIN_KEY header
  app.get('/api/telemetry/stats', (req, res) => {
    if (!process.env.MAILMIND_ADMIN_KEY || req.headers['x-admin-key'] !== process.env.MAILMIND_ADMIN_KEY)
      return res.sendStatus(403);
    res.json(store.telemetryStats());
  });
}

// and malformed-JSON body-parser errors, returning JSON instead of an HTML error page.
app.use((err, req, res, next) => {
  console.error("Unhandled route error:", err.message);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || "internal error" });
});

// Last-resort process guards so a stray rejection logs instead of silently killing the
// NSSM service mid-request. (uncaughtException leaves the process in an undefined state —
// log and let NSSM restart cleanly rather than limping on.)
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e && e.message ? e.message : e));
process.on("uncaughtException",  (e) => { console.error("uncaughtException:", e && e.stack ? e.stack : e); process.exit(1); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, "127.0.0.1", () => {
  console.log(`\n✅ Mailmind running at http://localhost:${PORT}`);
  console.log(`   Default AI: Groq ${DEFAULT_MODEL} (free)\n`);
});
