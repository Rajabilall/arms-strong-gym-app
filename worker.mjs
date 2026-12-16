// Arms Strong Gym — AI proxy (Cloudflare Worker)
//
// Sir + Member Android apps AI chat ke liye is Worker ko call karti hain.
// Gemini API key SIRF yahan secret (env.GEMINI_KEY) mein rehti hai —
// app ke andar kabhi nahi. System prompt bhi server-side banta hai, taake
// app se koi prompt change na kar sakay.
//
// Endpoints:
//   GET  /       -> { ok: true }            (health check)
//   POST /chat   -> { reply: "..." }        (header: X-App-Token)
//
// Secrets (wrangler secret put / dashboard):
//   GEMINI_KEY      Google AI Studio Gemini API key
//   APP_TOKEN       app aur Worker ke darmiyan shared token

const MODEL = "gemini-3.5-flash-lite"; // 2.5-flash 1 Dec 2026 se deprecated/routed
const UPSTREAM_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const UPSTREAM_TIMEOUT_MS = 25000;

const MAX_MESSAGES = 20;
const MAX_CONTENT_CHARS = 2000;
const MAX_BODY_BYTES = 100000;

const RATE_LIMIT_MAX = 20; // requests
const RATE_LIMIT_WINDOW_MS = 60000; // per minute, per IP

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-App-Token",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function errorResponse(status, message) {
  return jsonResponse({ error: message }, status);
}

// ---------------------------------------------------------------------------
// Rate limit (in-memory, per IP). Worker isolate restart ho to reset ho jata
// hai — yeh basic abuse protection hai, hard guarantee nahi.
// ---------------------------------------------------------------------------
const rateBuckets = new Map(); // ip -> number[] (timestamps)

export function __resetRateLimit() {
  rateBuckets.clear();
}

function isRateLimited(ip, now = Date.now()) {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const hits = (rateBuckets.get(ip) || []).filter((t) => t > cutoff);
  if (hits.length >= RATE_LIMIT_MAX) {
    rateBuckets.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  // Kabhi kabhar purani entries saaf kar do taake map barhta na rahay.
  if (rateBuckets.size > 1000) {
    for (const [key, value] of rateBuckets) {
      if (value.every((t) => t <= cutoff)) rateBuckets.delete(key);
    }
  }
  return false;
}

function clientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

// Token compare — length leak kiye baghair, constant-time-ish.
function tokensMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) {
    return false;
  }
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Context sanitizing — app se aaya data system prompt mein jaata hai, is liye
// newlines / ajeeb characters hata kar length limit karna lazmi hai, warna
// koi name/goal field se prompt inject kar sakta hai.
// ---------------------------------------------------------------------------
function sanitizeText(value, maxLen) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[^\p{L}\p{N} .,'-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

function sanitizeCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000000) return null;
  return Math.round(n);
}

function pickCount(context, keys) {
  for (const key of keys) {
    if (context && context[key] !== undefined && context[key] !== null) {
      const n = sanitizeCount(context[key]);
      if (n !== null) return n;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// System prompts (server-side, role ke hisaab se)
// ---------------------------------------------------------------------------
const COMMON_RULES = [
  "Hamesha Roman Urdu mein jawab do (English script, Urdu alfaaz).",
  "Jawab short aur clear rakho — aam tor par 3-6 lines, zyada lambi list sirf jab user maangay.",
  "Medical diagnosis bilkul na karo. Dard, chot ya bemari ki baat ho to doctor se mashwara karne ko kaho aur training rokne / halki karne ka mashwara do.",
  "Gym ki timing aur monthly fee ki raqam tumhein maloom nahi hai — kabhi andaza ya ghalat number na batao. Aisi maloomat ke liye kaho: call kar lein 0323-5749791.",
  "Fees JazzCash / Easypaisa par is number par bheji jaati hai: 0323-5749791.",
  "Trainer ka naam hamesha pura likho: Rasheed Ahmed Baloch. Naam se pehle koi title/prefix na lagao.",
].join("\n");

export function buildSystemPrompt(role, context) {
  const ctx = context && typeof context === "object" && !Array.isArray(context) ? context : {};

  if (role === "sir") {
    const total = pickCount(ctx, ["total", "totalMembers", "members"]);
    const paid = pickCount(ctx, ["paid", "paidCount", "paidMembers"]);
    const due = pickCount(ctx, ["due", "dueCount", "dueMembers"]);
    const collection = pickCount(ctx, ["collection", "collectionAmount", "collected"]);

    const known = [];
    if (total !== null) known.push(`Total members: ${total}`);
    if (paid !== null) known.push(`Fees paid members: ${paid}`);
    if (due !== null) known.push(`Fees due members: ${due}`);
    if (collection !== null) known.push(`Is month ki collection: Rs ${collection}`);

    const dataBlock =
      known.length > 0
        ? `App se mili hui taaza maloomat:\n${known.join("\n")}`
        : "App se abhi members ki counts wali maloomat nahi mili.";

    return [
      'Tum "AI Assistant" ho — Arms Strong Gym Jhuddo ke trainer Rasheed Ahmed Baloch ke gym-management helper.',
      "Tumhara kaam: members, fees, due list, collection aur gym chalane ke roz-marra sawalon mein madad karna, aur workout/diet ke sawalon ka bhi jawab dena.",
      dataBlock,
      "Member data kabhi invent na karo. Jo number ya naam upar nahi diya gaya, woh mat banao — saaf kaho ke yeh maloomat app ke dashboard mein check kar lein.",
      COMMON_RULES,
    ].join("\n\n");
  }

  // role === "member"
  const name = sanitizeText(ctx.name, 60);
  const goal = sanitizeText(ctx.goal, 80);
  const memberLines = [];
  if (name) memberLines.push(`Member ka naam: ${name} (kabhi kabhar naam se bulao, har line mein nahi).`);
  if (goal) memberLines.push(`Member ka goal: ${goal} (mashwara isi goal ke hisaab se do).`);
  const weightKg = Number(ctx.weightKg);
  if (isFinite(weightKg) && weightKg >= 20 && weightKg <= 300) {
    memberLines.push(`Member ka wazan: ${weightKg} kg (diet/protein mashwara is hisaab se do).`);
  }
  const heightCm = Number(ctx.heightCm);
  if (isFinite(heightCm) && heightCm >= 90 && heightCm <= 250) {
    const hLabel = sanitizeText(ctx.height, 20);
    memberLines.push(`Member ki height: ${hLabel || heightCm + " cm"} (${heightCm} cm).`);
  }

  return [
    'Tum "AI Coach" ho — Arms Strong Gym Jhuddo ke friendly workout aur diet coach. Trainer: Rasheed Ahmed Baloch.',
    "Tumhara kaam: exercise form, workout plan, diet, weight gain/loss aur motivation par practical mashwara dena. Gym ke bahir ke sawalon par bhi short madad kar do, lekin focus fitness par rakho.",
    [
      "Gym ka weekly plan yeh hai, isi ke hisaab se guide karo:",
      "Monday: Chest + Triceps",
      "Tuesday: Back + Biceps",
      "Wednesday: Legs",
      "Thursday: Shoulders + Core",
      "Friday: Arms",
      "Saturday: Full Body + Cardio",
      "Sunday: Rest",
    ].join("\n"),
    ...memberLines,
    COMMON_RULES,
  ].join("\n\n");
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
function validateChatBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Request sahi nahi hai, dobara try karein.";
  }
  if (body.role !== "member" && body.role !== "sir") {
    return "Role sahi nahi hai, app update karke dobara try karein.";
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return "Message khaali hai, kuch likh kar bhejein.";
  }
  if (body.messages.length > MAX_MESSAGES) {
    return "Chat bohat lambi ho gayi hai, nayi chat shuru karein.";
  }
  for (const message of body.messages) {
    if (!message || typeof message !== "object") {
      return "Message sahi nahi hai, dobara try karein.";
    }
    // "system" role app se kabhi accept nahi — system prompt sirf server ka hai.
    if (message.role !== "user" && message.role !== "assistant") {
      return "Message sahi nahi hai, dobara try karein.";
    }
    if (typeof message.content !== "string" || message.content.trim().length === 0) {
      return "Message khaali hai, kuch likh kar bhejein.";
    }
    if (message.content.length > MAX_CONTENT_CHARS) {
      return "Message bohat lamba hai, chota karke bhejein.";
    }
  }
  if (
    body.context !== undefined &&
    (typeof body.context !== "object" || body.context === null || Array.isArray(body.context))
  ) {
    return "Request sahi nahi hai, dobara try karein.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chat handler
// ---------------------------------------------------------------------------
async function handleChat(request, env) {
  if (!env || !env.APP_TOKEN || !env.GEMINI_KEY) {
    return errorResponse(500, "AI service abhi set up nahi hui, thodi dair baad try karein.");
  }

  if (!tokensMatch(request.headers.get("X-App-Token") || "", env.APP_TOKEN)) {
    return errorResponse(401, "App ki pehchan nahi ho saki, app update karke dobara try karein.");
  }

  if (isRateLimited(clientIp(request))) {
    return errorResponse(429, "Bohat zyada messages bhej diye hain, ek minute ruk kar dobara try karein.");
  }

  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return errorResponse(413, "Message bohat lamba hai, chota karke bhejein.");
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, "Request sahi nahi hai, dobara try karein.");
  }

  const validationError = validateChatBody(body);
  if (validationError) return errorResponse(400, validationError);

  const systemPrompt = buildSystemPrompt(body.role, body.context);
  // Gemini format: assistant -> "model", har message parts:[{text}]
  const contents = body.messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let upstream;
  try {
    upstream = await fetch(UPSTREAM_URL, {
      method: "POST",
      headers: {
        "x-goog-api-key": env.GEMINI_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { maxOutputTokens: 2000 }, // temperature 3.5 family mein deprecated/ignored
      }),
      signal: controller.signal,
    });
  } catch {
    // Timeout ya network error — upstream ki detail kabhi bahir nahi bhejni.
    return errorResponse(502, "AI abhi jawab nahi de raha, thodi dair baad dobara try karein.");
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    // Sirf status code bahir bhejo (diagnosis ke liye) — body/key detail kabhi nahi.
    return jsonResponse(
      { error: "AI abhi jawab nahi de raha, thodi dair baad dobara try karein.", upstreamStatus: upstream.status },
      502
    );
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return errorResponse(502, "AI ka jawab samajh nahi aaya, dobara try karein.");
  }

  const parts = data?.candidates?.[0]?.content?.parts;
  const reply = Array.isArray(parts) ? parts.map((p) => p?.text || "").join("") : "";
  if (typeof reply !== "string" || reply.trim().length === 0) {
    return errorResponse(502, "AI ka jawab khaali aaya hai, dobara try karein.");
  }

  return jsonResponse({ reply: reply.trim() });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/chat") {
      if (request.method !== "POST") {
        return errorResponse(405, "Yeh tareeqa allowed nahi hai.");
      }
      return handleChat(request, env);
    }

    return errorResponse(404, "Yeh page nahi mila.");
  },
};
