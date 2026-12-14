import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onCloudRun } from "./accounts.ts";
import { handleAuth, readSession } from "./auth.ts";
import { householdFor } from "./sharing.ts";
import {
  createPhotoPickerSession,
  deletePhotoPickerSession,
  downloadPickedJpeg,
  fetchPrimaryCalendar,
  getPhotoPickerSession,
  listPickedPhoto,
  oauthConfigured,
  refreshGoogleAccessToken,
} from "./google.ts";
import { isAllowedCalendarRedirect, isAllowedCalendarUrl, occurrencesFromIcs } from "./schedule.ts";
import { noteStatusChange, snapQuarter } from "./status.ts";
import type { CalendarOccurrence } from "./schedule.ts";
import {
  backgroundField,
  cleanText,
  createStore,
  eventField,
  keepCalendarChoices,
  hiddenFromField,
  routinesField,
  jpegBytesFromDataUrl,
  openStore,
  photoName,
  presetField,
  StoreError,
} from "./store.ts";
import type { DayEvent, Household, StoredHousehold, StoredPerson } from "./types.ts";
import { MAX_NOTE, MAX_PRESETS, PERSON_IDS } from "./types.ts";
import type { Store } from "./store.ts";
import { appVersion, loadAppVersion } from "./version.ts";

const JSON_LIMIT = 1_200_000;
const ICS_LIMIT = 2_000_000;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function createHouseholdServer(options: { publicDir: string; dataFile?: string; store?: Store }) {
  if (!options.store && !options.dataFile) throw new Error("A data file or store is required");
  const store = options.store ?? createStore(options.dataFile ?? "");
  const server = http.createServer((req, res) => {
    void handle(req, res, store, options.publicDir).catch((error: unknown) => {
      if (res.headersSent) return;
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      if (error instanceof StoreError) {
        console.error(error.message);
        const safe = /photo|too big|too large/i.test(error.message) ? error.message : "Household data file needs attention. Check the server log.";
        sendJson(res, 500, { error: safe });
        return;
      }
      console.error(error);
      sendJson(res, 500, { error: "Something went wrong" });
    });
  });
  return {
    server,
    store,
    refreshCalendars: () => refreshAll(store),
  };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, store: Store, publicDir: string): Promise<void> {
  const url = new URL(req.url || "/", "http://localhost");
  const method = req.method || "GET";
  if (await handleAuth(req, res, store, url)) return;

  if (url.pathname === "/api/health" && method === "GET") {
    sendJson(res, 200, { ok: true, store: store.kind });
    return;
  }

  if (url.pathname === "/api/household" && method === "GET") {
    assertReader(req);
    const household = await store.getPublic();
    const since = url.searchParams.get("since");
    if (since !== null && Number(since) === household.revision) {
      sendEmpty(res, 204);
      return;
    }
    sendJson(res, 200, viewerView(req, household));
    return;
  }

  const personMatch = /^\/api\/people\/([a-z0-9-]+)$/.exec(url.pathname);
  const calendarMatch = /^\/api\/people\/([a-z0-9-]+)\/calendar$/.exec(url.pathname);
  const refreshMatch = /^\/api\/people\/([a-z0-9-]+)\/calendar\/refresh$/.exec(url.pathname);

  if (personMatch && method === "PATCH") {
    const body = await readJson(req);
    // Each person's status and day are theirs alone. Others can look, not change.
    assertEditor(req, personMatch[1] ?? "");
    await storeSharedPhoto(store, personMatch[1] ?? "", body);
    const household = await store.update((data) => {
      const person = mustPerson(data, personMatch[1] ?? "");
      applyPatch(person, body);
    });
    sendJson(res, 200, viewerView(req, household));
    return;
  }

  if (calendarMatch && method === "PUT") {
    assertEditor(req, calendarMatch[1] ?? "");
    const body = await readJson(req);
    const raw = body && typeof body === "object" && "url" in body ? (body as { url?: unknown }).url : "";
    const calendarUrl = typeof raw === "string" ? raw.trim() : "";
    if (!isAllowedCalendarUrl(calendarUrl)) {
      throw new HttpError(400, "Paste an https://calendar.google.com secret iCal address.");
    }
    await store.update((data) => {
      const person = mustPerson(data, calendarMatch[1] ?? "");
      person.calendarUrl = calendarUrl;
      person.calendarError = null;
    });
    sendJson(res, 200, viewerView(req, await refreshPerson(store, calendarMatch[1] ?? "")));
    return;
  }

  if (calendarMatch && method === "DELETE") {
    assertEditor(req, calendarMatch[1] ?? "");
    const household = await store.update((data) => {
      const person = mustPerson(data, calendarMatch[1] ?? "");
      person.calendarUrl = "";
      person.calendarError = null;
      person.calendarLoadedAt = null;
      person.events = person.events.filter((event) => event.source !== "google");
    });
    sendJson(res, 200, viewerView(req, household));
    return;
  }

  if (refreshMatch && method === "POST") {
    assertEditor(req, refreshMatch[1] ?? "");
    sendJson(res, 200, viewerView(req, await refreshPerson(store, refreshMatch[1] ?? "")));
    return;
  }

  const backgroundMatch = /^\/api\/people\/([a-z0-9-]+)\/background\.jpg$/.exec(url.pathname);
  if (backgroundMatch && method === "GET") {
    assertReader(req);
    const bytes = await store.getPersonImage(backgroundMatch[1] ?? "");
    if (!bytes) throw new HttpError(404, "No photo");
    res.writeHead(200, {
      "content-type": "image/jpeg",
      "cache-control": "private, max-age=86400",
      "content-length": bytes.length,
      ...baseHeaders(),
    });
    res.end(bytes);
    return;
  }

  const photosMatch = /^\/api\/people\/([a-z0-9-]+)\/photos\/picker$/.exec(url.pathname);
  if (photosMatch && (method === "POST" || method === "GET" || method === "DELETE")) {
    assertEditor(req, photosMatch[1] ?? "");
    sendJson(res, 200, viewerView(req, await handlePhotoPicker(store, photosMatch[1] ?? "", method, url.searchParams.get("apply") === "return")));
    return;
  }

  const disconnectMatch = /^\/api\/people\/([a-z0-9-]+)\/google$/.exec(url.pathname);
  if (disconnectMatch && method === "DELETE") {
    assertEditor(req, disconnectMatch[1] ?? "");
    const household = await store.update((data) => {
      const person = mustPerson(data, disconnectMatch[1] ?? "");
      clearGoogle(person);
      person.events = person.events.filter((event) => event.source !== "google");
    });
    sendJson(res, 200, viewerView(req, household));
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    throw new HttpError(404, "Not found");
  }

  if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed");
  serveStatic(res, publicDir, url.pathname, method === "HEAD");
}

function applyPatch(person: StoredPerson, body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected an object");
  const patch = body as Record<string, unknown>;

  if ("name" in patch) {
    const name = cleanText(patch.name, 40);
    if (!name) throw new HttpError(400, "Name can't be empty");
    person.name = name;
  }
  if ("defaultMessage" in patch) {
    if (typeof patch.defaultMessage !== "string") throw new HttpError(400, "Default message is invalid");
    person.defaultMessage = cleanText(patch.defaultMessage, 140);
  }
  if ("defaultInterruptibility" in patch) {
    if (patch.defaultInterruptibility !== "available" && patch.defaultInterruptibility !== "busy" && patch.defaultInterruptibility !== "dnd") {
      throw new HttpError(400, "Default interruptibility is invalid");
    }
    person.defaultInterruptibility = patch.defaultInterruptibility;
  }
  if ("defaultDurationMinutes" in patch) {
    if (patch.defaultDurationMinutes === null) person.defaultDurationMinutes = null;
    else if (
      typeof patch.defaultDurationMinutes !== "number" ||
      !Number.isInteger(patch.defaultDurationMinutes) ||
      patch.defaultDurationMinutes < 1 ||
      patch.defaultDurationMinutes > 10080
    ) {
      throw new HttpError(400, "Duration must be a whole number of minutes, or blank.");
    } else person.defaultDurationMinutes = patch.defaultDurationMinutes;
  }
  if ("message" in patch) {
    if (typeof patch.message !== "string") throw new HttpError(400, "Message is invalid");
    person.message = cleanText(patch.message, 140);
  }
  if ("interruptibility" in patch) {
    if (patch.interruptibility !== "available" && patch.interruptibility !== "busy" && patch.interruptibility !== "dnd") {
      throw new HttpError(400, "Interruptibility is invalid");
    }
    person.interruptibility = patch.interruptibility;
  }
  let chosenStart: Date | null = null;
  if ("statusSetAt" in patch && patch.statusSetAt != null) {
    if (typeof patch.statusSetAt !== "string") throw new HttpError(400, "Starts at is invalid");
    const parsed = Date.parse(patch.statusSetAt);
    if (!Number.isFinite(parsed)) throw new HttpError(400, "Starts at is invalid");
    chosenStart = snapQuarter(new Date(parsed));
  }
  // Setting a status by hand restarts its timer, even when the words match what was stored.
  // The bar may have been showing a block, and this choice now covers it.
  if ("message" in patch || "interruptibility" in patch || chosenStart) noteStatusChange(person, chosenStart ?? new Date(), chosenStart !== null);
  // A note goes with the status it was written for. A new status without one has none.
  if ("statusNote" in patch) {
    if (typeof patch.statusNote !== "string") throw new HttpError(400, "Note is invalid");
    person.statusNote = cleanText(patch.statusNote, MAX_NOTE);
  } else if ("message" in patch || "interruptibility" in patch) {
    person.statusNote = "";
  }
  // A typed end holds the status over blocks until then. Null goes back to the timer and the next block.
  if ("statusEndsAt" in patch) {
    if (!("message" in patch || "interruptibility" in patch || chosenStart)) {
      noteStatusChange(person, person.statusSetAt ? new Date(person.statusSetAt) : new Date(), Boolean(person.statusSetAt));
    }
    if (patch.statusEndsAt !== null) {
      const ends = typeof patch.statusEndsAt === "string" ? Date.parse(patch.statusEndsAt) : Number.NaN;
      const starts = person.statusSetAt ? Date.parse(person.statusSetAt) : Date.now();
      if (!Number.isFinite(ends)) throw new HttpError(400, "Ends at is invalid");
      const snapped = snapQuarter(new Date(ends));
      if (snapped.getTime() <= starts) throw new HttpError(400, "Ends at must be after Starts at.");
      person.statusExpiresAt = snapped.toISOString();
      person.statusEndChosen = true;
    }
  }
  if ("calendarPriority" in patch) {
    if (patch.calendarPriority !== "calendar" && patch.calendarPriority !== "blocks") throw new HttpError(400, "calendarPriority is invalid");
    person.calendarPriority = patch.calendarPriority;
  }
  if ("routines" in patch) {
    const routines = routinesField(patch.routines);
    if (!routines) throw new HttpError(400, "A block needs words, a start, and an end that differs from the start.");
    person.routines = routines;
  }
  if ("hiddenFrom" in patch) {
    const hiddenFrom = hiddenFromField(patch.hiddenFrom, person.id);
    if (!hiddenFrom) throw new HttpError(400, "Sharing must list other people in the household.");
    person.hiddenFrom = hiddenFrom;
  }
  if ("showNext" in patch) {
    if (typeof patch.showNext !== "boolean") throw new HttpError(400, "showNext is invalid");
    person.showNext = patch.showNext;
  }
  if ("nextMessage" in patch) {
    if (patch.nextMessage === null || (typeof patch.nextMessage === "string" && cleanText(patch.nextMessage, 140) === "")) {
      person.nextMessage = null;
      person.nextInterruptibility = null;
      person.nextAt = null;
      person.nextEndsAt = null;
      person.nextNote = "";
    } else {
      if (typeof patch.nextMessage !== "string") throw new HttpError(400, "Next status is invalid");
      const nextMessage = cleanText(patch.nextMessage, 140);
      const nextInterruptibility = patch.nextInterruptibility;
      if (nextInterruptibility !== "available" && nextInterruptibility !== "busy" && nextInterruptibility !== "dnd") {
        throw new HttpError(400, "Next needs an availability.");
      }
      const at = typeof patch.nextAt === "string" ? Date.parse(patch.nextAt) : Number.NaN;
      if (!Number.isFinite(at)) throw new HttpError(400, "Next needs a time.");
      person.nextMessage = nextMessage;
      person.nextInterruptibility = nextInterruptibility;
      person.nextAt = snapQuarter(new Date(at)).toISOString();
      person.nextEndsAt = null;
      if (patch.nextNote !== undefined && typeof patch.nextNote !== "string") throw new HttpError(400, "Next's note is invalid");
      person.nextNote = cleanText(patch.nextNote, MAX_NOTE);
      if (patch.nextEndsAt != null) {
        const ends = typeof patch.nextEndsAt === "string" ? Date.parse(patch.nextEndsAt) : Number.NaN;
        if (!Number.isFinite(ends)) throw new HttpError(400, "Next's end is invalid");
        const snapped = snapQuarter(new Date(ends));
        if (snapped.getTime() <= Date.parse(person.nextAt)) throw new HttpError(400, "Next must end after it starts.");
        person.nextEndsAt = snapped.toISOString();
      }
    }
  }
  if ("background" in patch) {
    const background = backgroundField(patch.background);
    if (!background) throw new HttpError(400, "Background is invalid");
    person.background = background;
  }
  if ("presets" in patch) {
    if (!Array.isArray(patch.presets) || patch.presets.length > MAX_PRESETS) throw new HttpError(400, "Presets are invalid");
    person.presets = patch.presets.map((item) => {
      const preset = presetField(item);
      if (!preset) throw new HttpError(400, "A preset is invalid");
      return preset;
    });
  }
  if ("calendarAvailability" in patch) {
    const choice = patch.calendarAvailability as { id?: unknown; interruptibility?: unknown } | null;
    const value = choice?.interruptibility;
    if (!choice || typeof choice !== "object" || (value !== "available" && value !== "busy" && value !== "dnd")) {
      throw new HttpError(400, "Calendar availability is invalid");
    }
    const event = person.events.find((item) => item.source === "google" && !item.allDay && item.id === choice.id);
    if (!event) throw new HttpError(404, "That calendar event is gone. Refresh and try again.");
    event.interruptibility = value;
  }
  if ("events" in patch) {
    if (!Array.isArray(patch.events)) throw new HttpError(400, "Events are invalid");
    const incoming: DayEvent[] = [];
    for (const item of patch.events) {
      if (item && typeof item === "object" && (item as { source?: unknown }).source === "google") continue;
      const event = eventField(item, false);
      if (!event) throw new HttpError(400, "A day event is invalid");
      incoming.push(event);
    }
    const google = person.events.filter((event) => event.source === "google");
    if (incoming.length + google.length > 80) throw new HttpError(400, "Too many events");
    person.events = [...incoming, ...google];
  }
}

function mustPerson(data: StoredHousehold, id: string): StoredPerson {
  if (!PERSON_IDS.includes(id as (typeof PERSON_IDS)[number])) throw new HttpError(404, "No such person");
  const person = data.people.find((item) => item.id === id);
  if (!person) throw new HttpError(404, "No such person");
  return person;
}

function boardRequiresGoogle(): boolean {
  return onCloudRun() || oauthConfigured();
}

function assertReader(req: http.IncomingMessage): void {
  if (!boardRequiresGoogle()) return;
  const session = readSession(req);
  if (!session || session.mode !== "google") throw new HttpError(401, "Sign in with Google.");
}

/** Who is reading, when the request says. A browser that has not chosen who it is sees everyone. */
function viewerOf(req: http.IncomingMessage): string | null {
  const session = readSession(req);
  if (!session) return null;
  if (oauthConfigured()) return session.mode === "google" ? session.personId : null;
  return session.personId;
}

/** Every response that carries the household goes through here, so a hidden person stays hidden. */
function viewerView<T>(req: http.IncomingMessage, body: T): T {
  const viewer = viewerOf(req);
  if (!viewer || !body || typeof body !== "object") return body;
  if (Array.isArray((body as { people?: unknown }).people)) return householdFor(body as unknown as Household, viewer) as unknown as T;
  const inner = (body as { household?: unknown }).household;
  if (inner && typeof inner === "object" && Array.isArray((inner as { people?: unknown }).people)) {
    return { ...body, household: householdFor(inner as Household, viewer) };
  }
  return body;
}

function assertEditor(req: http.IncomingMessage, personId: string): void {
  if (onCloudRun() && !oauthConfigured()) throw new HttpError(401, "Sign in with Google.");
  if (!oauthConfigured()) {
    const session = readSession(req);
    if (session?.mode === "dev" && session.personId !== personId) {
      throw new HttpError(403, "Only this person can change that.");
    }
    return;
  }
  const session = readSession(req);
  if (!session || session.mode !== "google" || session.personId !== personId) {
    throw new HttpError(403, "Sign in with the Google account for this person to change them.");
  }
}


function clearGoogle(person: StoredPerson): void {
  person.googleSub = null;
  person.googleEmail = null;
  person.googleRefreshToken = null;
  person.googleAccessToken = null;
  person.googleAccessTokenExpiresAt = null;
  person.googleScopes = "";
  person.photosPickerSessionId = null;
}

async function googleAccessToken(store: Store, personId: string): Promise<string> {
  const person = (await store.readStored()).people.find((item) => item.id === personId);
  if (!person?.googleRefreshToken) throw new HttpError(400, "This person has not connected a Google account.");
  const expiry = person.googleAccessTokenExpiresAt ? Date.parse(person.googleAccessTokenExpiresAt) : 0;
  if (person.googleAccessToken && expiry > Date.now() + 60_000) return person.googleAccessToken;
  const refreshed = await refreshGoogleAccessToken(person.googleRefreshToken);
  await store.update((data) => {
    const current = data.people.find((item) => item.id === personId);
    if (!current) return;
    current.googleAccessToken = refreshed.accessToken;
    current.googleAccessTokenExpiresAt = refreshed.expiresAt;
    if (refreshed.scope) current.googleScopes = refreshed.scope;
  });
  return refreshed.accessToken;
}

async function handlePhotoPicker(store: Store, id: string, method: string, returnImage = false) {
  if (!oauthConfigured()) throw new HttpError(400, "Google sign-in is not configured, so Google Photos is unavailable.");
  const person = (await store.readStored()).people.find((item) => item.id === id);
  if (!person) throw new HttpError(404, "No such person");
  if (!person.googleScopes.includes("photospicker.mediaitems.readonly")) {
    throw new HttpError(400, "Photo access was not granted. Sign out, sign in again, and allow photos.");
  }
  if (method === "DELETE") {
    const token = person.photosPickerSessionId ? await googleAccessToken(store, id) : "";
    if (person.photosPickerSessionId && token) await deletePhotoPickerSession(token, person.photosPickerSessionId);
    return store.update((data) => {
      const current = mustPerson(data, id);
      current.photosPickerSessionId = null;
    });
  }
  if (method === "POST") {
    const token = await googleAccessToken(store, id);
    const session = await createPhotoPickerSession(token);
    await store.update((data) => {
      mustPerson(data, id).photosPickerSessionId = session.id;
    });
    return { done: false, pickerUri: session.pickerUri, pollIntervalMs: session.pollIntervalMs };
  }
  if (!person.photosPickerSessionId) return { done: false, cancelled: true };
  const token = await googleAccessToken(store, id);
  const session = await getPhotoPickerSession(token, person.photosPickerSessionId);
  if (!session.mediaItemsSet) return { done: false, pollIntervalMs: session.pollIntervalMs };
  const picked = await listPickedPhoto(token, person.photosPickerSessionId);
  await deletePhotoPickerSession(token, person.photosPickerSessionId);
  if (!picked) {
    const household = await store.update((data) => {
      mustPerson(data, id).photosPickerSessionId = null;
    });
    return { done: true, empty: true, household };
  }
  let image: string;
  try {
    image = await downloadPickedJpeg(token, picked.baseUrl);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "Google Photos did not download.");
  }
  if (returnImage) {
    const household = await store.update((data) => {
      mustPerson(data, id).photosPickerSessionId = null;
    });
    return { done: true, image, imageName: picked.filename, household };
  }
  const bytes = jpegBytesFromDataUrl(image);
  if (!bytes) throw new HttpError(400, "That photo could not be saved. Pick another.");
  await store.setPersonImage(id, bytes);
  const household = await store.update((data) => {
    const current = mustPerson(data, id);
    current.background = { color: current.background.color, image: "stored", imageName: photoName(picked.filename) };
    current.photosPickerSessionId = null;
  });
  return { done: true, household };
}

async function storeSharedPhoto(store: Store, personId: string, body: unknown): Promise<void> {
  if (!body || typeof body !== "object" || !("background" in body)) return;
  const background = (body as { background?: unknown }).background;
  if (!background || typeof background !== "object") return;
  const image = (background as { image?: unknown }).image;
  if (image == null) {
    await store.setPersonImage(personId, null);
    return;
  }
  if (typeof image !== "string" || image === "stored") return;
  const bytes = jpegBytesFromDataUrl(image);
  if (!bytes) throw new HttpError(400, "That photo could not be saved. Use a JPEG.");
  if (bytes.length > 350_000) throw new HttpError(413, "That photo is too big to save. Try a smaller one.");
  await store.setPersonImage(personId, bytes);
  (background as { image: string }).image = "stored";
}

async function refreshPerson(store: Store, id: string) {
  if (!PERSON_IDS.includes(id as (typeof PERSON_IDS)[number])) throw new HttpError(404, "No such person");
  const existing = (await store.readStored()).people.find((person) => person.id === id);
  if (!existing) throw new HttpError(404, "No such person");
  if (existing.googleScopes.includes("calendar.readonly") && existing.googleRefreshToken) {
    return refreshGoogleCalendar(store, id);
  }
  if (!existing.calendarUrl) throw new HttpError(400, "Connect Google Calendar, or paste a secret iCal address.");
  const url = existing.calendarUrl;
  try {
    const ics = await fetchIcs(url);
    const now = Date.now();
    const occurrences = occurrencesFromIcs(ics, new Date(now - 36 * 60 * 60 * 1000), new Date(now + 72 * 60 * 60 * 1000));
    const googleEvents = occurrences.map((occurrence, index) => googleEvent(occurrence, index));
    return await store.update((data) => {
      const person = mustPerson(data, id);
      if (person.calendarUrl !== url) return;
      const kept = person.events.filter((event) => event.source !== "google");
      person.events = [...kept, ...keepCalendarChoices(person.events, googleEvents)].slice(0, 80);
      person.calendarError = null;
      person.calendarLoadedAt = new Date().toISOString();
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) throw error;
    console.error(`Calendar refresh failed for ${id}`);
    return store.update((data) => {
      const person = data.people.find((item) => item.id === id);
      if (!person || person.calendarUrl !== url) return;
      person.calendarError = "Could not load that calendar. The link stays saved — try Refresh.";
    });
  }
}

async function refreshGoogleCalendar(store: Store, id: string) {
  try {
    const token = await googleAccessToken(store, id);
    const now = Date.now();
    const events = await fetchPrimaryCalendar(token, new Date(now - 36 * 60 * 60 * 1000), new Date(now + 72 * 60 * 60 * 1000));
    return await store.update((data) => {
      const person = mustPerson(data, id);
      const kept = person.events.filter((event) => event.source !== "google");
      person.events = [...kept, ...keepCalendarChoices(person.events, events)].slice(0, 80);
      person.calendarError = null;
      person.calendarLoadedAt = new Date().toISOString();
    });
  } catch (error) {
    console.error(`Calendar refresh failed for ${id}`);
    return store.update((data) => {
      const person = data.people.find((item) => item.id === id);
      if (!person) return;
      person.calendarError = error instanceof Error ? error.message : "Could not load Google Calendar.";
    });
  }
}

async function refreshAll(store: Store): Promise<void> {
  let ids: string[] = [];
  try {
    ids = (await store.readStored()).people.filter((person) => person.calendarUrl).map((person) => person.id);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return;
  }
  for (const id of ids) {
    try {
      await refreshPerson(store, id);
    } catch {
      console.error(`Calendar refresh failed for ${id}`);
    }
  }
}

function googleEvent(occurrence: CalendarOccurrence, index: number): DayEvent {
  const stamp = occurrence.allDay ? (occurrence.date ?? "") : occurrence.start.toISOString();
  return {
    id: `g${fnv(`${index}|${occurrence.title}|${stamp}`)}`,
    title: cleanText(occurrence.title, 80) || "(No title)",
    allDay: occurrence.allDay,
    interruptibility: null,
    source: "google",
    date: occurrence.date,
    endDate: occurrence.endDate,
    startTime: null,
    endTime: null,
    start: occurrence.allDay ? null : occurrence.start.toISOString(),
    end: occurrence.allDay ? null : occurrence.end.toISOString(),
  };
}

function fnv(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function fetchIcs(startUrl: string): Promise<string> {
  let current = startUrl;
  for (let hop = 0; hop < 3; hop += 1) {
    const allowed = hop === 0 ? isAllowedCalendarUrl(current) : isAllowedCalendarRedirect(current);
    if (!allowed) throw new HttpError(400, "Paste an https://calendar.google.com secret iCal address.");
    const response = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
      headers: { accept: "text/calendar, text/plain, */*", "user-agent": "HouseholdStatus/1.0" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Calendar redirect had no destination");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new Error("Calendar download failed");
    return await readLimitedText(response, ICS_LIMIT);
  }
  throw new Error("Calendar redirect was too long");
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > limit) throw new Error("Calendar feed is too large");
    return text;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Calendar feed is too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(concatBytes(chunks));
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > JSON_LIMIT) throw new HttpError(413, "That update is too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected JSON");
  }
}

function serveStatic(res: http.ServerResponse, publicDir: string, pathname: string, head: boolean): void {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  if (!rel || rel.includes("\0")) throw new HttpError(404, "Not found");
  const root = path.resolve(publicDir);
  const file = path.resolve(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(404, "Not found");
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, "Not found");
  const ext = path.extname(file);
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
  };
  const type = types[ext];
  if (!type) throw new HttpError(404, "Not found");
  res.writeHead(200, {
    "content-type": type,
    "cache-control": "no-cache",
    ...baseHeaders(),
  });
  if (head) {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...baseHeaders(),
  });
  res.end(payload);
}

function sendEmpty(res: http.ServerResponse, status: number): void {
  res.writeHead(status, { "cache-control": "no-store", ...baseHeaders() });
  res.end();
}

function baseHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
  };
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "0.0.0.0";
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT must be a number from 1 to 65535");
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = process.env.PUBLIC_DIR ? path.resolve(process.env.PUBLIC_DIR) : path.join(here, "public");
  if (!fs.existsSync(path.join(publicDir, "index.html"))) {
    console.error(`Frontend is missing at ${publicDir}. Run npm run build.`);
    process.exit(1);
  }
  let app: ReturnType<typeof createHouseholdServer>;
  try {
    const store = await openStore(import.meta.url);
    app = createHouseholdServer({ publicDir, store });
    await app.store.getPublic();
    await loadAppVersion();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  app.server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") console.error(`Port ${port} is already in use.`);
    else console.error(error);
    process.exit(1);
  });
  app.server.listen(port, host, () => {
    console.log(`Household status ${appVersion()} at http://${host}:${port}`);
    console.log(`Shared data: ${app.store.location}`);
    console.log(
      oauthConfigured()
        ? "Google sign-in: configured"
        : onCloudRun()
          ? "Google sign-in: not configured (board hidden)"
          : "Google sign-in: not configured (local shortcut)",
    );
  });
}

const entry = process.argv[1];
if (entry && path.resolve(entry) === fileURLToPath(import.meta.url)) main();
