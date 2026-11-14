const encoder = new TextEncoder();
const hex = (value: ArrayBuffer) =>
  Array.from(new Uint8Array(value), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function validSecret(secret: unknown): secret is string {
  return typeof secret === "string" && encoder.encode(secret).byteLength >= 32;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signedText(
  timestamp: string,
  method: string,
  path: string,
  body: string,
) {
  const hash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  return encoder.encode(`${timestamp}\n${method}\n${path}\n${hash}`);
}

export async function sign(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string,
) {
  if (!validSecret(secret)) throw new Error("invalid_configuration");
  return hex(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      await signedText(timestamp, method, path, body),
    ),
  );
}

export async function verify(
  request: Request,
  secret: unknown,
  body: string,
  now = Date.now(),
) {
  if (!validSecret(secret)) return false;
  const timestamp = request.headers.get("x-scheduler-timestamp") ?? "";
  const signature = request.headers.get("x-scheduler-signature") ?? "";
  if (
    !/^\d{10}$/.test(timestamp) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    return false;
  const url = new URL(request.url);
  if (url.search) return false;
  const signatureBytes = Uint8Array.from(signature.match(/../g)!, (byte) =>
    Number.parseInt(byte, 16),
  );
  return crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    signatureBytes,
    await signedText(timestamp, request.method, url.pathname, body),
  );
}

export async function signedHeaders(
  secret: string,
  method: string,
  path: string,
  body: string,
  now = Date.now(),
) {
  const timestamp = String(Math.floor(now / 1000));
  return {
    "content-type": "application/json",
    "x-scheduler-timestamp": timestamp,
    "x-scheduler-signature": await sign(secret, timestamp, method, path, body),
  };
}
