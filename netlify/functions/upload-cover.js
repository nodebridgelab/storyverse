// upload-cover.js — server-side book cover upload to Supabase Storage
// Receives: multipart form with `file` (image) and `token` (user JWT)
// Returns: { url } of the uploaded cover

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = "covers";
const MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

exports.handler = async (event) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };

  if (event.httpMethod === "OPTIONS")
    return { statusCode: 204, headers: cors, body: "" };

  if (event.httpMethod !== "POST")
    return { statusCode: 405, headers: cors, body: "Method not allowed" };

  try {
    // Parse multipart body — Netlify gives base64 for binary
    const contentType = event.headers["content-type"] || "";
    if (!contentType.includes("multipart/form-data"))
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "Expected multipart/form-data" }) };

    // Extract boundary
    const boundary = contentType.split("boundary=")[1];
    if (!boundary)
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "No boundary" }) };

    const bodyBuf = Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");

    // Parse parts
    const parts = parseMultipart(bodyBuf, boundary);
    const filePart = parts.find(p => p.name === "file");
    const tokenPart = parts.find(p => p.name === "token");

    if (!filePart)
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "No file provided" }) };

    const token = tokenPart ? tokenPart.data.toString("utf8").trim() : null;
    if (!token)
      return { statusCode: 401, headers: cors, body: JSON.stringify({ error: "No auth token" }) };

    // Validate mime type
    const mime = filePart.contentType || "application/octet-stream";
    if (!ALLOWED.has(mime))
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "Only JPEG, PNG, WebP or GIF allowed" }) };

    // Validate size
    if (filePart.data.length > MAX_BYTES)
      return { statusCode: 400, headers: cors, body: JSON.stringify({ error: "File too large (max 2 MB)" }) };

    // Verify token with Supabase — must be authenticated
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` },
    });
    if (!userRes.ok)
      return { statusCode: 401, headers: cors, body: JSON.stringify({ error: "Invalid or expired session" }) };

    // Build filename: timestamp + random + ext
    const ext = mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : mime === "image/gif" ? "gif" : "jpg";
    const filename = `cover_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;

    // Upload to Supabase Storage using service key (bypasses RLS for server)
    const upRes = await fetch(
      `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${filename}`,
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          "Content-Type": mime,
          "Cache-Control": "public, max-age=31536000",
        },
        body: filePart.data,
      }
    );

    if (!upRes.ok) {
      const err = await upRes.text();
      console.error("Storage upload error:", err);
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: "Upload failed" }) };
    }

    // Public URL
    const url = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${filename}`;
    return {
      statusCode: 200,
      headers: { ...cors, "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    };

  } catch (e) {
    console.error("upload-cover error:", e);
    return { statusCode: 500, headers: cors, body: JSON.stringify({ error: "Server error" }) };
  }
};

// Simple multipart parser (no external deps)
function parseMultipart(buf, boundary) {
  const parts = [];
  const sep = Buffer.from(`--${boundary}`);
  const nl = Buffer.from("\r\n");
  const dbl = Buffer.from("\r\n\r\n");

  let pos = 0;
  while (pos < buf.length) {
    const start = indexOf(buf, sep, pos);
    if (start === -1) break;
    pos = start + sep.length;
    if (buf[pos] === 45 && buf[pos + 1] === 45) break; // --boundary-- end

    // Skip \r\n after boundary
    if (buf[pos] === 13) pos += 2;

    // Find header/body split
    const headerEnd = indexOf(buf, dbl, pos);
    if (headerEnd === -1) break;

    const headerStr = buf.slice(pos, headerEnd).toString("utf8");
    pos = headerEnd + dbl.length;

    // Find next boundary
    const nextBound = indexOf(buf, sep, pos);
    const dataEnd = nextBound === -1 ? buf.length : nextBound - 2; // -2 for \r\n before boundary

    const data = buf.slice(pos, dataEnd);
    pos = nextBound !== -1 ? nextBound : buf.length;

    // Parse headers
    const nameMatch = headerStr.match(/name="([^"]+)"/);
    const ctMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
    if (nameMatch) {
      parts.push({
        name: nameMatch[1],
        contentType: ctMatch ? ctMatch[1].trim() : null,
        data,
      });
    }
  }
  return parts;
}

function indexOf(buf, search, start = 0) {
  for (let i = start; i <= buf.length - search.length; i++) {
    let found = true;
    for (let j = 0; j < search.length; j++) {
      if (buf[i + j] !== search[j]) { found = false; break; }
    }
    if (found) return i;
  }
  return -1;
}
