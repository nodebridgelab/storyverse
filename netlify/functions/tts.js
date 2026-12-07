// STORYVERSE TTS Proxy — Google Gemini TTS
// API key stored server-side only in GEMINI_API_KEY env variable

const ALLOWED_ORIGINS = [
  "https://storyverse.in",
  "https://storyverse-reads.netlify.app",
];
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.netlify\.app$/.test(origin)) return true;
  return false;
}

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

setInterval(() => {
  const now = Date.now();
  for (const ip in rateLimitStore) {
    rateLimitStore[ip] = rateLimitStore[ip].filter(t => now - t < RATE_WINDOW);
    if (rateLimitStore[ip].length === 0) delete rateLimitStore[ip];
  }
}, 300000);

// Gemini voice map — voice param from frontend mapped to Gemini voice names
// Gemini supports: Aoede, Charon, Fenrir, Kore, Puck, Schedar, Zubenelgenubi etc.
const VOICE_MAP = {
  nova:    "Aoede",    // warm female
  shimmer: "Kore",     // soft female
  alloy:   "Puck",     // neutral
  echo:    "Charon",   // calm male
  onyx:    "Fenrir",   // deep male
  fable:   "Schedar",  // expressive
};

exports.handler = async (event) => {
  const origin = event.headers["origin"] || "";

  if (origin && !isAllowedOrigin(origin)) {
    return {
      statusCode: 403,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Forbidden" }),
    };
  }

  const corsOrigin = isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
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

  const ip =
    event.headers["x-nf-client-connection-ip"] ||
    event.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    "unknown";
  if (!checkRate(ip)) {
    return { statusCode: 429, headers, body: JSON.stringify({ error: "Too many requests" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { text, voice = "nova" } = body;

  if (!text || typeof text !== "string" || text.trim().length === 0) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Text required" }) };
  }
  if (text.length > MAX_TEXT_LEN) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Text too long" }) };
  }

  const ALLOWED_VOICES = new Set(Object.keys(VOICE_MAP));
  if (!ALLOWED_VOICES.has(voice)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid voice" }) };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: "TTS not configured" }) };
  }

  try {
    const geminiVoice = VOICE_MAP[voice] || "Aoede";

    // Gemini TTS API
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: geminiVoice }
              }
            }
          }
        }),
      }
    );

    if (!response.ok) {
      const err = await response.text();
      console.error("Gemini TTS error:", err);
      return { statusCode: 502, headers, body: JSON.stringify({ error: "TTS API error" }) };
    }

    const result = await response.json();

    // Extract base64 audio from Gemini response
    const part = result?.candidates?.[0]?.content?.parts?.[0];
    const audioData = part?.inlineData?.data;
    const mimeType = part?.inlineData?.mimeType || "audio/wav";

    if (!audioData) {
      console.error("No audio in Gemini response:", JSON.stringify(result).slice(0, 500));
      return { statusCode: 502, headers, body: JSON.stringify({ error: "No audio returned" }) };
    }

    // Gemini TTS returns PCM audio — convert to WAV so browsers can play it
    // mimeType is usually "audio/L16;codec=pcm;rate=24000" or similar
    const sampleRate = (() => {
      const m = String(mimeType).match(/rate=(\d+)/i);
      return m ? parseInt(m[1]) : 24000;
    })();

    // If it's already a standard format (mp3/wav/ogg), pass through directly
    const isRaw = /L16|pcm/i.test(mimeType);
    let finalAudio = audioData;

    if (isRaw) {
      // Decode base64 PCM, build WAV header, re-encode to base64
      const pcmBuffer = Buffer.from(audioData, "base64");
      const numChannels = 1;
      const bitsPerSample = 16;
      const byteRate = sampleRate * numChannels * bitsPerSample / 8;
      const blockAlign = numChannels * bitsPerSample / 8;
      const dataSize = pcmBuffer.length;
      const headerSize = 44;
      const wav = Buffer.alloc(headerSize + dataSize);

      // RIFF header
      wav.write("RIFF", 0); wav.writeUInt32LE(headerSize - 8 + dataSize, 4); wav.write("WAVE", 8);
      wav.write("fmt ", 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(numChannels, 22); wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(byteRate, 28); wav.writeUInt16LE(blockAlign, 32);
      wav.writeUInt16LE(bitsPerSample, 34);
      wav.write("data", 36); wav.writeUInt32LE(dataSize, 40);
      pcmBuffer.copy(wav, 44);

      finalAudio = wav.toString("base64");
    }

    return {
      statusCode: 200,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ audioContent: finalAudio, format: isRaw ? "wav" : "mp3" }),
    };

  } catch (err) {
    console.error("TTS function error:", err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: "Internal error" }) };
  }
};
