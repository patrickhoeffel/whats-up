import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { onCloudRun, parseHouseholdAccounts, resolveGoogleAccount } from "./accounts.ts";
import { appVersion } from "./version.ts";
import { googleAuthUrl, oauthConfigured } from "./google.ts";
import { normalizeOrder } from "./order.ts";
import { backgroundField, defaultDataFile } from "./store.ts";
import type { Store } from "./store.ts";
import { PERSON_IDS } from "./types.ts";

export type Session = {
  personId: string;
  mode: "google" | "dev";
  exp: number;
};

const SESSION_COOKIE = "whatsup_session";
const STATE_COOKIE = "whatsup_oauth_state";

export function publicBase(req: http.IncomingMessage): string {
  const configured = process.env.PUBLIC_BASE_URL?.trim().replace(/\/$/, "");
  if (configured) return configured;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() || "http";
  const hostHeader = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  return `${proto}://${host}`;
}

export function redirectUri(req: http.IncomingMessage): string {
  return `${publicBase(req)}/api/auth/google/callback`;
}

export function readSession(req: http.IncomingMessage): Session | null {
  const raw = readCookie(req, SESSION_COOKIE);
  const payload = raw ? verify(raw) : null;
  if (!payload || typeof payload.personId !== "string" || typeof payload.exp !== "number") return null;
  if (payload.exp < Date.now()) return null;
  if (!PERSON_IDS.includes(payload.personId as (typeof PERSON_IDS)[number])) return null;
  if (payload.mode !== "google" && payload.mode !== "dev") return null;
  return { personId: payload.personId, mode: payload.mode, exp: payload.exp };
}

export async function handleAuth(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: Store,
  url: URL,
): Promise<boolean> {
  const method = req.method || "GET";
  if (url.pathname === "/api/session" && method === "GET") {
    const session = readSession(req);
    const configured = oauthConfigured();
    const cloudRun = onCloudRun();
    const localShortcut = !cloudRun && !configured;
    const reveal = (configured && session?.mode === "google") || localShortcut;
    const stored = reveal ? await store.readStored() : null;
    const signedIn =
      session && stored ? stored.people.find((person) => person.id === session.personId) : undefined;
    sendJson(res, 200, {
      version: appVersion(),
      oauthConfigured: configured,
      cloudRun,
      personId: reveal ? session?.personId ?? null : null,
      mode: reveal ? session?.mode ?? null : null,
      email: session?.mode === "google" ? signedIn?.googleEmail ?? null : null,
      accountKey: session?.mode === "google" ? signedIn?.googleSub ?? null : null,
      people: reveal && stored ? stored.people.map((person) => ({ id: person.id, name: person.name })) : [],
    });
    return true;
  }

  if (url.pathname === "/api/me/order" && (method === "GET" || method === "PUT")) {
    const session = readSession(req);
    const stored = await store.readStored();
    const signedIn = session ? stored.people.find((person) => person.id === session.personId) : undefined;
    const accountKey = session?.mode === "google" ? signedIn?.googleSub ?? null : null;
    if (!accountKey) {
      if (method === "PUT") {
        sendJson(res, 200, { order: null, saved: false });
        return true;
      }
      sendJson(res, 200, { order: null });
      return true;
    }
    if (method === "GET") {
      sendJson(res, 200, { order: await store.getViewerOrder(accountKey) });
      return true;
    }
    const body = await readJson(req);
    const raw = body && typeof body === "object" && "order" in body ? (body as { order?: unknown }).order : null;
    if (!Array.isArray(raw)) {
      sendJson(res, 400, { error: "Order must be a list of people." });
      return true;
    }
    const order = await store.setViewerOrder(
      accountKey,
      normalizeOrder(raw.filter((id): id is string => typeof id === "string")),
    );
    sendJson(res, 200, { order, saved: true });
    return true;
  }

  if (url.pathname === "/api/me/backgrounds" && (method === "GET" || method === "PUT")) {
    const session = readSession(req);
    const stored = await store.readStored();
    const signedIn = session ? stored.people.find((person) => person.id === session.personId) : undefined;
    const accountKey = session?.mode === "google" ? signedIn?.googleSub ?? null : null;
    if (!accountKey) {
      sendJson(res, 200, { backgrounds: null, saved: false });
      return true;
    }
    if (method === "GET") {
      sendJson(res, 200, { backgrounds: await store.getViewerBackgrounds(accountKey) });
      return true;
    }
    const body = await readJson(req);
    const record = body && typeof body === "object" ? (body as { personId?: unknown; background?: unknown }) : {};
    const personId = typeof record.personId === "string" ? record.personId : "";
    if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) {
      sendJson(res, 400, { error: "Pick one of the four people." });
      return true;
    }
    if (record.background !== null && record.background !== undefined) {
      const parsed = backgroundField(record.background);
      if (!parsed) {
        sendJson(res, 400, { error: "Background is invalid." });
        return true;
      }
      const backgrounds = await store.setViewerBackground(accountKey, personId, parsed);
      sendJson(res, 200, { backgrounds, saved: true });
      return true;
    }
    if (record.background === null) {
      const backgrounds = await store.setViewerBackground(accountKey, personId, null);
      sendJson(res, 200, { backgrounds, saved: true });
      return true;
    }
    sendJson(res, 400, { error: "Background is invalid." });
    return true;
  }

  if (url.pathname === "/api/auth/dev" && method === "POST") {
    if (oauthConfigured() || onCloudRun()) {
      sendJson(res, 403, { error: "The local sign-in shortcut is not available." });
      return true;
    }
    const body = await readJson(req);
    const personId = body && typeof body === "object" && "personId" in body ? String((body as { personId?: unknown }).personId) : "";
    if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) {
      sendJson(res, 400, { error: "Pick one of the four people." });
      return true;
    }
    setCookie(res, SESSION_COOKIE, sign({ personId, mode: "dev", exp: Date.now() + 30 * 24 * 60 * 60 * 1000 }), req);
    sendJson(res, 200, { ok: true, personId });
    return true;
  }

  if (url.pathname === "/api/auth/logout" && method === "POST") {
    clearCookie(res, SESSION_COOKIE, req);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (url.pathname === "/api/auth/google/start" && method === "GET") {
    if (!oauthConfigured()) {
      sendText(res, 400, "Google sign-in is not configured. Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.");
      return true;
    }
    const nonce = crypto.randomBytes(16).toString("hex");
    setCookie(res, STATE_COOKIE, sign({ nonce, exp: Date.now() + 10 * 60 * 1000 }), req, 600);
    const location = googleAuthUrl({
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? "",
      redirectUri: redirectUri(req),
      state: nonce,
    });
    res.writeHead(302, { location });
    res.end();
    return true;
  }

  if (url.pathname === "/api/auth/google/callback" && method === "GET") {
    await finishGoogleSignIn(req, res, store, url);
    return true;
  }

  return false;
}

async function finishGoogleSignIn(req: http.IncomingMessage, res: http.ServerResponse, store: Store, url: URL): Promise<void> {
  const fail = (code: string) => {
    clearCookie(res, STATE_COOKIE, req);
    res.writeHead(302, { location: `/?auth=${encodeURIComponent(code)}` });
    res.end();
  };
  if (!oauthConfigured()) {
    fail("config");
    return;
  }
  if (url.searchParams.get("error")) {
    fail("denied");
    return;
  }
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const statePayload = verify(readCookie(req, STATE_COOKIE) ?? "");
  if (!code || !statePayload || statePayload.nonce !== state) {
    fail("state");
    return;
  }
  let personId = "";
  try {
    const { exchangeAuthCode } = await import("./google.ts");
    const linked = await exchangeAuthCode({ code, redirectUri: redirectUri(req) });
    await store.update((data) => {
      const decision = resolveGoogleAccount(
        data.people.map((person) => ({ id: person.id, googleSub: person.googleSub })),
        { sub: linked.sub, email: linked.email },
        parseHouseholdAccounts(process.env.HOUSEHOLD_GOOGLE_ACCOUNTS),
      );
      if (!decision.ok) {
        const error = new Error(decision.reason);
        error.name = decision.reason === "already-linked" ? "AlreadyLinked" : "UnknownAccount";
        throw error;
      }
      const person = data.people.find((item) => item.id === decision.personId);
      if (!person || (person.googleSub && person.googleSub !== linked.sub)) {
        const error = new Error("already-linked");
        error.name = "AlreadyLinked";
        throw error;
      }
      if (!person.googleSub) person.googleSub = linked.sub;
      person.googleEmail = linked.email;
      if (linked.refreshToken) person.googleRefreshToken = linked.refreshToken;
      person.googleAccessToken = linked.accessToken;
      person.googleAccessTokenExpiresAt = linked.expiresAt;
      person.googleScopes = linked.scope;
      personId = person.id;
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    fail(name === "AlreadyLinked" ? "already-linked" : name === "UnknownAccount" ? "unknown" : "failed");
    return;
  }
  if (!personId) {
    fail("failed");
    return;
  }
  clearCookie(res, STATE_COOKIE, req);
  setCookie(res, SESSION_COOKIE, sign({ personId, mode: "google", exp: Date.now() + 30 * 24 * 60 * 60 * 1000 }), req);
  res.writeHead(302, { location: "/" });
  res.end();
}

export function sign(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = crypto.createHmac("sha256", sessionSecret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verify(token: string): Record<string, unknown> | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = crypto.createHmac("sha256", sessionSecret()).update(body).digest("base64url");
  const left = Buffer.from(mac);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sessionSecret(): string {
  const fromEnv = process.env.SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const file = path.join(path.dirname(defaultDataFile(import.meta.url)), "session-secret");
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const created = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, created, { mode: 0o600 });
  return created;
}

function readCookie(req: http.IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function setCookie(res: http.ServerResponse, name: string, value: string, req: http.IncomingMessage, maxAge = 30 * 24 * 60 * 60): void {
  appendCookie(res, `${name}=${encodeURIComponent(value)}; ${cookieFlags(req)}; Max-Age=${maxAge}`);
}

function clearCookie(res: http.ServerResponse, name: string, req: http.IncomingMessage): void {
  appendCookie(res, `${name}=; ${cookieFlags(req)}; Max-Age=0`);
}

function appendCookie(res: http.ServerResponse, cookie: string): void {
  const current = res.getHeader("set-cookie");
  const list = Array.isArray(current) ? current.map(String) : current ? [String(current)] : [];
  res.setHeader("set-cookie", [...list, cookie]);
}

function cookieFlags(req: http.IncomingMessage): string {
  const secure = publicBase(req).startsWith("https://") ? "; Secure" : "";
  return `Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function sendText(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(message);
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
