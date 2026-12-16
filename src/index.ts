interface OutboundEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  replyTo?: string;
}

interface SendEmail {
  send(message: OutboundEmail): Promise<{ messageId: string }>;
}

export interface Env {
  EMAIL: SendEmail;
  EMAIL_FROM: string;
  EMAIL_TO: string;
  TURNSTILE_SECRET_KEY: string;
  TURNSTILE_HOSTNAMES: string;
  TURNSTILE_ACTION: string;
}

interface ContactFields {
  name: string;
  email: string;
  subject: string;
  message: string;
  turnstileToken: string;
}

const MAX_REQUEST_BYTES = 16 * 1024;
const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const SITEVERIFY_TIMEOUT_MS = 10_000;
// Matches "local@domain.tld" while rejecting whitespace and CR/LF, since this
// value is also used as the notification email's Reply-To header.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUBJECT_NEWLINE_RE = /[\r\n]/u;

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  return text.length >= min && text.length <= max ? text : null;
}

function validateFields(body: unknown): ContactFields | null {
  if (!isRecord(body)) {
    return null;
  }
  const name =
    body["name"] === undefined ? "" : trimmedText(body["name"], 0, 100);
  const email = trimmedText(body["email"], 1, 320);
  const subject = trimmedText(body["subject"], 1, 150);
  const message = trimmedText(body["message"], 1, 2000);
  const turnstileToken = body["turnstileToken"];
  if (
    name === null ||
    email === null ||
    !EMAIL_RE.test(email) ||
    subject === null ||
    SUBJECT_NEWLINE_RE.test(subject) ||
    message === null ||
    typeof turnstileToken !== "string" ||
    turnstileToken.length < 1 ||
    turnstileToken.length > 2048
  ) {
    return null;
  }
  return { name, email, subject, message, turnstileToken };
}

async function readBodyWithinLimit(request: Request): Promise<string | null> {
  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return text + decoder.decode();
      }

      totalBytes += value.byteLength;
      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function verifyTurnstile(
  token: string,
  secret: string,
  expectedAction: string,
  allowedHostnames: Set<string>,
  remoteIp: string | null,
  verifyFetch: typeof fetch,
): Promise<"success" | "rejected" | "upstream-error"> {
  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", token);
  if (remoteIp) {
    form.set("remoteip", remoteIp);
  }

  let response: Response;
  try {
    response = await verifyFetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    });
  } catch {
    return "upstream-error";
  }
  if (!response.ok) {
    return "upstream-error";
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return "upstream-error";
  }

  if (!isRecord(data)) {
    return "rejected";
  }
  const hostname =
    typeof data["hostname"] === "string" ? data["hostname"].toLowerCase() : "";
  return data["success"] === true &&
    data["action"] === expectedAction &&
    allowedHostnames.has(hostname)
    ? "success"
    : "rejected";
}

// Asia/Tokyo has a fixed UTC+9 offset with no daylight saving time.
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function formatSubmittedAt(date: Date): string {
  const jst = new Date(date.getTime() + JST_OFFSET_MS).toISOString();
  return `${jst.slice(0, 10)} ${jst.slice(11, 16)} JST`;
}

const SEND_ERROR_CODES = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_EMAIL_SENDING_NOT_READY",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_RECIPIENT_SUPPRESSED",
  "E_ACCOUNT_SUSPENDED",
  "E_CONTENT_TOO_LARGE",
  "E_DELIVERY_FAILED",
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

type SendResult = { ok: true } | { ok: false; code: string };

async function sendEmail(
  binding: SendEmail,
  message: OutboundEmail,
): Promise<SendResult> {
  try {
    await binding.send(message);
    return { ok: true };
  } catch (error) {
    if (
      isRecord(error) &&
      typeof error["code"] === "string" &&
      SEND_ERROR_CODES.has(error["code"])
    ) {
      return { ok: false, code: error["code"] };
    }
    return {
      ok: false,
      code:
        error instanceof TypeError && !(isRecord(error) && "code" in error)
          ? "TYPE_ERROR"
          : "UNKNOWN_SEND_ERROR",
    };
  }
}

interface ContactDeps {
  verifyFetch?: typeof fetch;
  now?: () => Date;
  randomUUID?: () => string;
}

export async function handleContactRequest(
  request: Request,
  env: Env,
  deps: ContactDeps = {},
): Promise<Response> {
  const allowedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES ?? "")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean),
  );
  if (
    !env.TURNSTILE_SECRET_KEY ||
    !env.TURNSTILE_ACTION ||
    allowedHostnames.size === 0 ||
    typeof env.EMAIL?.send !== "function" ||
    !env.EMAIL_FROM ||
    !env.EMAIL_TO
  ) {
    return jsonResponse(500, { error: "Server misconfigured" });
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength);
    if (!Number.isFinite(declaredBytes) || declaredBytes > MAX_REQUEST_BYTES) {
      return jsonResponse(400, { error: "Invalid request" });
    }
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(415, { error: "Unsupported content type" });
  }

  let fields: ContactFields | null;
  try {
    const requestBody = await readBodyWithinLimit(request);
    fields =
      requestBody === null ? null : validateFields(JSON.parse(requestBody));
  } catch {
    fields = null;
  }
  if (!fields) {
    return jsonResponse(400, { error: "Invalid request" });
  }

  const remoteIp = request.headers.get("cf-connecting-ip");
  const verdict = await verifyTurnstile(
    fields.turnstileToken,
    env.TURNSTILE_SECRET_KEY,
    env.TURNSTILE_ACTION,
    allowedHostnames,
    remoteIp,
    deps.verifyFetch ?? fetch,
  );
  if (verdict === "upstream-error") {
    return jsonResponse(502, { error: "Verification service unavailable" });
  }
  if (verdict === "rejected") {
    return jsonResponse(400, { error: "Verification failed" });
  }

  const submitted = formatSubmittedAt((deps.now ?? (() => new Date()))());
  const reference = (deps.randomUUID ?? (() => crypto.randomUUID()))();
  const response = [
    `Submitted: ${submitted}`,
    `Name\n${fields.name || "(not provided)"}`,
    `Email\n${fields.email}`,
    `Subject\n${fields.subject}`,
    `Message\n${fields.message}`,
  ].join("\n\n");

  const sent = await sendEmail(env.EMAIL, {
    from: env.EMAIL_FROM,
    to: env.EMAIL_TO,
    replyTo: fields.email,
    subject: `New inquiry response: ${fields.subject}`,
    text: [
      "You have received a new response to the inquiry form (inquiry.dceoy.com).",
      response,
      `---\nReply to this email to reply to the sender.\nReference: ${reference}`,
    ].join("\n\n"),
  });
  if (!sent.ok) {
    return jsonResponse(502, { error: "Failed to send message" });
  }

  // The notification is authoritative: a failed copy never fails the request.
  const copy = await sendEmail(env.EMAIL, {
    from: env.EMAIL_FROM,
    to: fields.email,
    subject: `Your inquiry response: ${fields.subject}`,
    text: [
      "Your inquiry has been received. This is a copy of your response.",
      response,
      `---\nYou received this email because this address was entered in the form.\nIf you did not send this inquiry, you can ignore this email.\nReference: ${reference}`,
    ].join("\n\n"),
  });
  if (!copy.ok) {
    // biome-ignore lint/suspicious/noConsole: server-side log of a best-effort failure
    console.error(`Failed to send the sender copy email (code: ${copy.code})`);
  }

  return jsonResponse(200, { ok: true });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/api/contact") {
      return jsonResponse(404, { error: "Not found" });
    }
    if (request.method !== "POST") {
      return jsonResponse(
        405,
        { error: "Method not allowed" },
        { Allow: "POST" },
      );
    }
    return await handleContactRequest(request, env);
  },
};
