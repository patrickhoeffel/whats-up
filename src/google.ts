import type { DayEvent } from "./types.ts";

/** Scopes for sign-in, calendar, and choosing a background from Google Photos. */
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
] as const;

export function oauthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim());
}

export function googleAuthUrl(options: { redirectUri: string; state: string; clientId: string }): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", options.state);
  return url.toString();
}

export type GoogleTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  scope: string;
  email: string;
  sub: string;
};

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
};

export async function exchangeAuthCode(options: { code: string; redirectUri: string }): Promise<GoogleTokens> {
  const tokens = await tokenRequest({
    code: options.code,
    redirect_uri: options.redirectUri,
    grant_type: "authorization_code",
  });
  const profile = await fetchProfile(tokens.access_token ?? "");
  if (!tokens.access_token || !profile.email || !profile.sub) {
    throw new Error("Google did not return an account email.");
  }
  return toTokens(tokens, profile);
}

export async function refreshGoogleAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresAt: string | null; scope: string }> {
  const tokens = await tokenRequest({
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  if (!tokens.access_token) throw new Error("Google did not refresh the sign-in.");
  const expiresAt =
    typeof tokens.expires_in === "number" ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null;
  return { accessToken: tokens.access_token, expiresAt, scope: tokens.scope ?? "" };
}

export async function fetchPrimaryCalendar(accessToken: string, rangeStart: Date, rangeEnd: Date): Promise<DayEvent[]> {
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("timeMin", rangeStart.toISOString());
  url.searchParams.set("timeMax", rangeEnd.toISOString());
  url.searchParams.set("maxResults", "80");
  const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error("Google Calendar did not load.");
  const body = (await response.json()) as { items?: GoogleCalendarItem[] };
  return mapCalendarItems(body.items ?? []);
}

export type PickerSession = {
  id: string;
  pickerUri: string;
  mediaItemsSet: boolean;
  pollIntervalMs: number;
};

export async function createPhotoPickerSession(accessToken: string): Promise<PickerSession> {
  const response = await fetch("https://photospicker.googleapis.com/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: "{}",
  });
  if (!response.ok) throw new Error("Google Photos could not open a picker.");
  return parsePickerSession(await response.json());
}

export async function getPhotoPickerSession(accessToken: string, sessionId: string): Promise<PickerSession> {
  const response = await fetch(`https://photospicker.googleapis.com/v1/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error("Google Photos picker session is no longer available.");
  return parsePickerSession(await response.json());
}

export async function listPickedPhoto(accessToken: string, sessionId: string): Promise<{ baseUrl: string; mimeType: string; filename: string | null } | null> {
  const url = new URL("https://photospicker.googleapis.com/v1/mediaItems");
  url.searchParams.set("sessionId", sessionId);
  url.searchParams.set("pageSize", "1");
  const response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error("Google Photos did not return the chosen photo.");
  const body = (await response.json()) as { mediaItems?: Array<Record<string, unknown>> };
  const item = body.mediaItems?.[0];
  if (!item) return null;
  const mediaFile = item.mediaFile && typeof item.mediaFile === "object" ? (item.mediaFile as Record<string, unknown>) : item;
  const baseUrl = typeof mediaFile.baseUrl === "string" ? mediaFile.baseUrl : "";
  const mimeType = typeof mediaFile.mimeType === "string" ? mediaFile.mimeType : "image/jpeg";
  const filename = typeof mediaFile.filename === "string" ? mediaFile.filename : null;
  if (!baseUrl) return null;
  return { baseUrl, mimeType, filename };
}

/** Ask Google for a small JPEG. The baseUrl expires and needs the OAuth token, so the server copies the bytes. */
export function sizedPhotoUrl(baseUrl: string, width: number): string {
  const trimmed = baseUrl.trim().replace(/=w\d+(-h\d+)?(?:-[a-z]+)*$/i, "");
  return `${trimmed}=w${width}`;
}

function looksLikeJpeg(bytes: Buffer, contentType: string): boolean {
  const type = contentType.toLowerCase();
  if (type.includes("jpeg") || type.includes("jpg")) return true;
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export async function downloadPickedJpeg(accessToken: string, baseUrl: string): Promise<string> {
  let lastError = "Google Photos did not download.";
  for (const width of [640, 320]) {
    const response = await fetch(sizedPhotoUrl(baseUrl, width), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      lastError = "Google Photos did not download.";
      continue;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!looksLikeJpeg(bytes, response.headers.get("content-type") ?? "")) {
      lastError = "That photo is not a JPEG the board can store. Pick another.";
      continue;
    }
    if (bytes.length > 450_000) {
      lastError = "That photo is too big to save. Pick another.";
      continue;
    }
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  }
  throw new Error(lastError);
}

export async function deletePhotoPickerSession(accessToken: string, sessionId: string): Promise<void> {
  await fetch(`https://photospicker.googleapis.com/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${accessToken}` },
  });
}

type GoogleCalendarItem = {
  id?: string;
  summary?: string;
  status?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
};

export function mapCalendarItems(items: GoogleCalendarItem[]): DayEvent[] {
  const events: DayEvent[] = [];
  for (const [index, item] of items.entries()) {
    if (item.status === "cancelled" || !item.start) continue;
    const title = (item.summary || "(No title)").replace(/\s+/g, " ").trim().slice(0, 80) || "(No title)";
    const id = `gcal${shortId(`${index}|${item.id ?? title}|${item.start.dateTime ?? item.start.date ?? ""}`)}`;
    if (item.start.date) {
      events.push({
        id,
        title,
        allDay: true,
        interruptibility: null,
        source: "google",
        date: item.start.date,
        endDate: item.end?.date ?? null,
        startTime: null,
        endTime: null,
        start: null,
        end: null,
      });
      continue;
    }
    if (!item.start.dateTime || !item.end?.dateTime) continue;
    events.push({
      id,
      title,
      allDay: false,
      interruptibility: null,
      source: "google",
      date: null,
      endDate: null,
      startTime: null,
      endTime: null,
      start: new Date(item.start.dateTime).toISOString(),
      end: new Date(item.end.dateTime).toISOString(),
    });
  }
  return events;
}

function parsePickerSession(value: unknown): PickerSession {
  const body = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const id = typeof body.id === "string" ? body.id : "";
  const pickerUri = typeof body.pickerUri === "string" ? body.pickerUri : "";
  if (!id || !pickerUri) throw new Error("Google Photos did not return a picker link.");
  const polling = body.pollingConfig && typeof body.pollingConfig === "object" ? (body.pollingConfig as { pollInterval?: string }) : {};
  const seconds = /^(\d+)s$/.exec(polling.pollInterval ?? "")?.[1];
  const pollIntervalMs = Math.min(10_000, Math.max(1500, seconds ? Number(seconds) * 1000 : 2500));
  return { id, pickerUri, mediaItemsSet: body.mediaItemsSet === true, pollIntervalMs };
}

async function tokenRequest(fields: Record<string, string>): Promise<TokenResponse> {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) throw new Error("Google sign-in is not configured.");
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...fields });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new Error("Google rejected the sign-in.");
  return (await response.json()) as TokenResponse;
}

async function fetchProfile(accessToken: string): Promise<{ email?: string; sub?: string }> {
  const response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error("Google did not return the account.");
  return (await response.json()) as { email?: string; sub?: string };
}

function toTokens(tokens: TokenResponse, profile: { email?: string; sub?: string }): GoogleTokens {
  return {
    accessToken: tokens.access_token ?? "",
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: typeof tokens.expires_in === "number" ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
    scope: tokens.scope ?? GOOGLE_SCOPES.join(" "),
    email: profile.email ?? "",
    sub: profile.sub ?? "",
  };
}

function shortId(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
