import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const MAX_BODY_BYTES = 40 * 1024;
const RATE_LIMIT_MS = 60_000;
const MAX_RATE_LIMIT_KEYS = 4096;
const expiresAt = new Map<string, number>();

function textField(min: number, max: number) {
  return z.string().max(max)
    .transform((text) => text.replace(/<[^<>]*>|\p{Cc}/gu, "").trim())
    .pipe(z.string().min(min));
}

const contactSchema = z.object({
  name: textField(2, 80),
  email: z.string().trim().max(254).toLowerCase().pipe(z.email()),
  subject: textField(1, 200),
  message: textField(5, 5000),
});

// Count bytes from the stream as Content-Length is optional.
async function readBody(request: NextRequest): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, size);
      if (value.byteLength > MAX_BODY_BYTES - size) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function isRateLimited(email: string, request: NextRequest) {
  const now = Date.now();
  for (const [key, expiry] of expiresAt) {
    if (expiry > now) break;
    expiresAt.delete(key);
  }

  const keys = [`email:${email}`];
  // Only Vercel's ingress is known to overwrite this header.
  const ip = process.env.VERCEL === "1" && request.headers.get("x-vercel-forwarded-for")?.split(",")[0].trim();
  if (ip && isIP(ip)) keys.push(`ip:${ip}`);
  if (keys.some((key) => expiresAt.has(key)) || expiresAt.size + keys.length > MAX_RATE_LIMIT_KEYS) {
    return true;
  }
  for (const key of keys) expiresAt.set(key, now + RATE_LIMIT_MS);
  return false;
}

export async function POST(request: NextRequest) {
  const bytes = await readBody(request);
  if (!bytes) return NextResponse.json({ error: "Body too large" }, { status: 413 });

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const result = contactSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: z.flattenError(result.error) }, { status: 400 });
  }

  const { name, email, subject, message } = result.data;
  if (isRateLimited(email, request)) {
    return NextResponse.json(
      { error: "Too many submissions. Please wait a moment." },
      { status: 429, headers: { "Retry-After": String(RATE_LIMIT_MS / 1000) } },
    );
  }

  const whatsappText = `📩 Nuevo mensaje desde la Landing Page\n\n👤 Nombre: ${name}\n📧 Email: ${email}\n🧩 Tipo de proyecto: ${subject}\n💬 Mensaje:\n${message}\n\nPor favor, responde al cliente lo antes posible.`;
  const url = new URL("https://wa.me/573115315662");
  url.searchParams.set("text", whatsappText);
  return NextResponse.json({ success: true, redirectUrl: url.href });
}
