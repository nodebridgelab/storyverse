// STORYVERSE TTS Proxy — OpenAI TTS (natural Hindi voice)
// API key stored server-side only in OPENAI_API_KEY env variable

const ALLOWED_ORIGINS = [
  "https://storyverse.in",
  "https://storyverse-reads.netlify.app",
];

const MAX_TEXT_LEN = 4096;

// Rate limiting — 30 requests per IP per minute
const rateLimitStore = {};
const RATE_LIMIT = 30;
const RATE_WINDOW = 60000;

function checkRate(ip) {
  const now = Date.now();
  if (!rateLimitStore[ip]) rateLimitStore[ip] = [];
  rateLimitStore[ip] = rateLimitStore[ip].filter(t => now - t < RATE_WINDOW);
  if (rateLimitStore[ip].length >= RATE_LIMIT) return false;
  rateLimitStore[ip].push(now);
  return true;
}

// Cleanup old IPs every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const ip in rateLimitStore) {
    rateLimitStore[ip] = rateLimitStore[ip].filter(t => now - t < RATE_WINDOW);
    if (rateLimitStore[ip].length === 0) delete rateLimitStore[ip];
  }
}, 300000);

exports.handler = async (event) => {
  const origin = event.headers["origin"] || "";
  const corsOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];

  const headers = {
    "Access-Control-Allow-Origin": corsOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  // Rate limit
  const ip = event.headers["x-forwarded-for"]?.split(",")[0]?.trim() || "unknown";
  if (!checkRate(ip)) {
    return { statusCode: 429, headers, body: JSON.stringify({ error: "Too many requests" }) };
  }

  // Parse body
  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { text, voice = "nova", speed = 1.0 } = body;

  // Validate
  if (!text || typeof text !== "string" || text.trim().length === 0) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Text required" }) };
  }
  if (text.length > MAX_TEXT_LEN) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Text too long" }) };
  }

  // Allowed voices — OpenAI TTS voices
  const ALLOWED_VOICES = new Set(["alloy", "echo", "fable", "onyx", "nova", "shimmer"]);
  if (!ALLOWED_VOICES.has(voice)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid voice" }) };
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: "TTS not configured" }) };
  }

  try {
    // Call OpenAI TTS API
    const response = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1-hd",   // High quality model
        input: text,
        voice: voice,         // nova = natural female, onyx = natural male
        speed: Math.min(Math.max(speed, 0.25), 4.0),
        response_format: "mp3",
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error("OpenAI TTS error:", err);
      return { statusCode: 502, headers, body: JSON.stringify({ error: "TTS API error" }) };
    }

    // Convert audio to base64
    const audioBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(audioBuffer).toString("base64");

    return {
      statusCode: 200,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ audioContent: base64Audio, format: "mp3" }),
    };

  } catch (err) {
    console.error("TTS function error:", err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "Internal error" }) };
  }
};
