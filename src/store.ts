import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOrder } from "./order.ts";
import { applyDueNext, revertExpiredStatuses, stampMissingStatusTimes } from "./status.ts";
import type { Background, Block, DayEvent, Household, Person, Routines, StoredHousehold, StoredPerson } from "./types.ts";
import { MAX_NOTE, MAX_PRESETS, PERSON_IDS } from "./types.ts";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const IMAGE_RE = /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i;

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

export type StoreKind = "file" | "firestore";

export type Store = {
  kind: StoreKind;
  /** Where this process reads and writes household data. No secrets. */
  location: string;
  getPublic(): Promise<Household>;
  readStored(): Promise<StoredHousehold>;
  update(mutator: (data: StoredHousehold) => void): Promise<Household>;
  getViewerOrder(accountKey: string): Promise<string[] | null>;
  setViewerOrder(accountKey: string, order: readonly string[]): Promise<string[]>;
  /** Null when this account has never saved an override. An empty map means they cleared them. */
  getViewerBackgrounds(accountKey: string): Promise<Record<string, Background> | null>;
  setViewerBackground(accountKey: string, personId: string, background: Background | null): Promise<Record<string, Background>>;
  /** JPEG bytes for a person's shared bar photo. Null when they have not set one. */
  getPersonImage(personId: string): Promise<Buffer | null>;
  setPersonImage(personId: string, jpeg: Buffer | null): Promise<void>;
};

/**
 * Firestore when Firebase credentials are configured or this process is on Cloud Run.
 * A local JSON file otherwise, so the app runs without a Google project.
 * DATA_STORE=file or DATA_STORE=firestore overrides that choice.
 */
export function selectStoreKind(env: NodeJS.ProcessEnv = process.env): StoreKind {
  const explicit = env.DATA_STORE?.trim().toLowerCase();
  if (explicit === "file" || explicit === "local") return "file";
  if (explicit === "firestore") return "firestore";
  if (explicit) throw new StoreError('DATA_STORE must be "file" or "firestore"');
  if (env.FIREBASE_SERVICE_ACCOUNT?.trim()) return "firestore";
  if (env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) return "firestore";
  if (env.K_SERVICE?.trim()) return "firestore";
  return "file";
}

export async function openStore(moduleUrl: string): Promise<Store> {
  const kind = selectStoreKind(process.env);
  if (kind === "file") return createStore(defaultDataFile(moduleUrl));
  const { createFirestoreStore } = await import("./firestore.ts");
  return createFirestoreStore();
}

export function defaultDataFile(moduleUrl: string): string {
  if (process.env.DATA_FILE) return path.resolve(process.env.DATA_FILE);
  const here = path.dirname(fileURLToPath(moduleUrl));
  return path.join(here, "..", "data", "household.json");
}

export function createStore(file: string): Store {
  let cache: StoredHousehold | null = null;
  let chain: Promise<void> = Promise.resolve();

  const load = (): StoredHousehold => {
    if (cache) return cache;
    if (!fs.existsSync(file)) {
      cache = defaultHousehold();
      writeDisk(file, cache);
      return cache;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new StoreError(`Could not read household data at ${file}`);
    }
    const rewrite = !householdPresetsUseOneText(parsed);
    cache = validateStored(parsed);
    if (rewrite) {
      cache.revision += 1;
      writeDisk(file, cache);
    }
    return cache;
  };

  const enqueue = <T>(fn: () => T): Promise<T> => {
    const run = chain.then(() => fn());
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const current = (): StoredHousehold => {
    const data = load();
    const now = new Date();
    const expired = revertExpiredStatuses(data.people, now);
    const appliedNext = applyDueNext(data.people, now);
    const stamped = stampMissingStatusTimes(data.people, now);
    if (expired || appliedNext || stamped) {
      data.revision += 1;
      cache = data;
      writeDisk(file, data);
    }
    return data;
  };

  return {
    kind: "file",
    location: file,
    async getPublic() {
      return enqueue(() => toPublic(current()));
    },
    async readStored() {
      return enqueue(() => structuredClone(current()));
    },
    update(mutator) {
      const run = chain.then(() => {
        const data = structuredClone(current());
        mutator(data);
        data.revision += 1;
        const validated = validateStored(data);
        cache = validated;
        writeDisk(file, validated);
        return toPublic(validated);
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async getViewerOrder(accountKey) {
      return enqueue(() => {
        const order = current().viewerOrders[accountKey];
        return order ? [...order] : null;
      });
    },
    setViewerOrder(accountKey, order) {
      const saved = normalizeOrder(order);
      const run = chain.then(() => {
        const data = structuredClone(current());
        data.viewerOrders = { ...data.viewerOrders, [accountKey]: saved };
        const validated = validateStored(data);
        cache = validated;
        writeDisk(file, validated);
        return saved;
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async getViewerBackgrounds(accountKey) {
      return enqueue(() => {
        const saved = current().viewerBackgrounds[accountKey];
        return saved ? structuredClone(saved) : null;
      });
    },
    async getPersonImage(personId) {
      return enqueue(() => readImageFile(imageFile(file, personId)));
    },
    setPersonImage(personId, jpeg) {
      const run = chain.then(() => {
        writeImageFile(imageFile(file, personId), jpeg);
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    setViewerBackground(accountKey, personId, background) {
      const run = chain.then(() => {
        const data = structuredClone(current());
        data.viewerBackgrounds = {
          ...data.viewerBackgrounds,
          [accountKey]: nextViewerBackgrounds(data.viewerBackgrounds[accountKey], personId, background),
        };
        const validated = validateStored(data);
        cache = validated;
        writeDisk(file, validated);
        return structuredClone(validated.viewerBackgrounds[accountKey] ?? {});
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

function nextViewerBackgrounds(
  current: Record<string, Background> | undefined,
  personId: string,
  background: Background | null,
): Record<string, Background> {
  if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person");
  const next = { ...(current ?? {}) };
  if (background === null) {
    delete next[personId];
    return next;
  }
  const parsed = backgroundField(background);
  if (!parsed) throw new StoreError("Background is invalid");
  next[personId] = parsed;
  return next;
}

export function publicBackgroundImage(person: { id: string; background: { image: string | null } }, revision: number): string | null {
  if (person.background.image === "stored") return `/api/people/${person.id}/background.jpg?v=${revision}`;
  return person.background.image;
}

function imageFile(dataFile: string, personId: string): string {
  if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person");
  return path.join(path.dirname(dataFile), `${path.basename(dataFile)}.images`, `${personId}.jpg`);
}

function readImageFile(target: string): Buffer | null {
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target);
}

function writeImageFile(target: string, jpeg: Buffer | null): void {
  if (!jpeg) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    return;
  }
  if (jpeg.length > 400_000 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new StoreError("That photo is too big to save. Try a smaller one.");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, jpeg);
}

export function jpegBytesFromDataUrl(value: string): Buffer | null {
  const match = /^data:image\/jpeg;base64,([a-z0-9+/]+={0,2})$/i.exec(value);
  if (!match?.[1]) return null;
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  return bytes;
}

export function toPublic(data: StoredHousehold): Household {
  return {
    revision: data.revision,
    people: data.people.map((person) => ({
      id: person.id,
      name: person.name,
      message: person.message,
      interruptibility: person.interruptibility,
      calendarPriority: person.calendarPriority,
      showNext: person.showNext,
      hiddenFrom: [...person.hiddenFrom],
      background: {
        color: person.background.color,
        image: publicBackgroundImage(person, data.revision),
        imageName: person.background.image ? (person.background.imageName ?? null) : null,
      },
      presets: person.presets.map((preset) => ({ ...preset })),
      events: person.events.map((event) => ({ ...event })),
      routines: cloneRoutines(person.routines),
      calendarConnected: person.calendarUrl.length > 0,
      calendarError: person.calendarError,
      calendarLoadedAt: person.calendarLoadedAt,
      updatedAt: person.updatedAt,
      statusSetAt: person.statusSetAt,
      statusExpiresAt: person.statusExpiresAt,
      statusEndChosen: person.statusEndChosen,
      statusNote: person.statusNote,
      defaultMessage: person.defaultMessage,
      defaultInterruptibility: person.defaultInterruptibility,
      defaultDurationMinutes: person.defaultDurationMinutes,
      nextMessage: person.nextMessage,
      nextInterruptibility: person.nextInterruptibility,
      nextAt: person.nextAt,
      nextEndsAt: person.nextEndsAt,
      nextNote: person.nextNote,
      googleEmail: person.googleEmail,
      hasCalendar: person.googleScopes.includes("calendar.readonly"),
      hasPhotos: person.googleScopes.includes("photospicker.mediaitems.readonly"),
    })),
  };
}

export function defaultHousehold(now = new Date()): StoredHousehold {
  const stamp = now.toISOString();
  const people = [patrick(), sue(), placeholder("person-3", "Jon", "#41a777", "Home", "available"), placeholder("person-4", "Sam", "#d29d22", "Out", "busy")];
  for (const person of people) person.statusSetAt = stamp;
  return {
    version: 1,
    revision: 1,
    people,
    viewerOrders: {},
    viewerBackgrounds: {},
  };
}

function patrick(): StoredPerson {
  return {
    id: "patrick",
    name: "Pat",
    message: "At my desk",
    interruptibility: "available",
    calendarPriority: "calendar",
    showNext: true,
    hiddenFrom: [],
    ...statusDefaults(),
    ...nextDefaults(),
    background: { color: "#3ea2b1", image: null },
    presets: [
      preset("patrick-desk", "At my desk", "available"),
      preset("patrick-meeting", "In a meeting", "busy"),
      preset("patrick-heads", "Heads down", "dnd"),
      preset("patrick-out", "Out", "busy"),
      preset("patrick-asleep", "Asleep", "dnd"),
    ],
    events: [],
    routines: { weekday: [], weekend: [] },
    ...blankGoogle(),
    calendarUrl: "",
    calendarError: null,
    calendarLoadedAt: null,
    updatedAt: null,
  };
}

function sue(): StoredPerson {
  return {
    id: "sue",
    name: "Sue",
    message: "In the office",
    interruptibility: "busy",
    calendarPriority: "calendar",
    showNext: true,
    hiddenFrom: [],
    ...statusDefaults(),
    ...nextDefaults(),
    background: { color: "#d17d83", image: null },
    presets: [
      preset("sue-office", "In the office", "busy"),
      preset("sue-deep", "Deep work", "dnd"),
      preset("sue-knock", "Come knock", "available"),
      preset("sue-up", "Upstairs", "available"),
      preset("sue-asleep", "Asleep", "dnd"),
    ],
    events: [],
    routines: { weekday: [], weekend: [] },
    ...blankGoogle(),
    calendarUrl: "",
    calendarError: null,
    calendarLoadedAt: null,
    updatedAt: null,
  };
}

function placeholder(
  id: string,
  name: string,
  color: string,
  message: string,
  interruptibility: StoredPerson["interruptibility"],
): StoredPerson {
  return {
    id,
    name,
    message,
    interruptibility,
    calendarPriority: "calendar",
    showNext: true,
    hiddenFrom: [],
    ...statusDefaults(),
    ...nextDefaults(),
    background: { color, image: null },
    presets: [
      preset(`${id}-home`, "Home", "available"),
      preset(`${id}-out`, "Out", "busy"),
      preset(`${id}-asleep`, "Asleep", "dnd"),
    ],
    events: [],
    routines: { weekday: [], weekend: [] },
    ...blankGoogle(),
    calendarUrl: "",
    calendarError: null,
    calendarLoadedAt: null,
    updatedAt: null,
  };
}

function statusDefaults(): Pick<
  StoredPerson,
  "statusSetAt" | "statusExpiresAt" | "statusEndChosen" | "statusNote" | "defaultMessage" | "defaultInterruptibility" | "defaultDurationMinutes"
> {
  return {
    statusSetAt: null,
    statusExpiresAt: null,
    statusEndChosen: false,
    statusNote: "",
    defaultMessage: "Open",
    defaultInterruptibility: "available",
    defaultDurationMinutes: 60,
  };
}

function nextDefaults(): Pick<StoredPerson, "nextMessage" | "nextInterruptibility" | "nextAt" | "nextEndsAt" | "nextNote"> {
  return { nextMessage: null, nextInterruptibility: null, nextAt: null, nextEndsAt: null, nextNote: "" };
}

function blankGoogle(): Pick<
  StoredPerson,
  | "googleEmail"
  | "googleSub"
  | "googleRefreshToken"
  | "googleAccessToken"
  | "googleAccessTokenExpiresAt"
  | "googleScopes"
  | "photosPickerSessionId"
> {
  return {
    googleEmail: null,
    googleSub: null,
    googleRefreshToken: null,
    googleAccessToken: null,
    googleAccessTokenExpiresAt: null,
    googleScopes: "",
    photosPickerSessionId: null,
  };
}

function preset(id: string, text: string, interruptibility: StoredPerson["interruptibility"]): StoredPerson["presets"][number] {
  return { id, text, interruptibility };
}

function cloneRoutines(routines: Routines): Routines {
  return {
    weekday: routines.weekday.map((block) => ({ ...block })),
    weekend: routines.weekend.map((block) => ({ ...block })),
  };
}

function writeDisk(file: string, data: StoredHousehold): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function validateStored(data: unknown): StoredHousehold {
  if (!data || typeof data !== "object") throw new StoreError("Household file is not an object");
  const record = data as Record<string, unknown>;
  if (record.version !== 1) throw new StoreError("Unsupported household file version");
  if (typeof record.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 1) {
    throw new StoreError("Household revision is invalid");
  }
  if (!Array.isArray(record.people) || record.people.length !== PERSON_IDS.length) {
    throw new StoreError("Household file must contain four people");
  }
  const people = record.people.map((person) => validatePerson(person));
  const ids = people.map((person) => person.id);
  for (const id of PERSON_IDS) {
    if (!ids.includes(id)) throw new StoreError(`Household file is missing ${id}`);
  }
  return {
    version: 1,
    revision: record.revision,
    people,
    viewerOrders: validateViewerOrders(record.viewerOrders),
    viewerBackgrounds: validateViewerBackgrounds(record.viewerBackgrounds),
  };
}

const ACCOUNT_KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export function validateViewerBackgrounds(value: unknown): Record<string, Record<string, Background>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const saved: Record<string, Record<string, Background>> = {};
  for (const [account, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ACCOUNT_KEY_RE.test(account) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const backgrounds: Record<string, Background> = {};
    for (const [personId, background] of Object.entries(raw as Record<string, unknown>)) {
      if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) continue;
      const parsed = backgroundField(background);
      if (!parsed) continue;
      backgrounds[personId] = parsed;
    }
    saved[account] = backgrounds;
  }
  return saved;
}

function validateViewerOrders(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const orders: Record<string, string[]> = {};
  for (const [key, order] of Object.entries(value as Record<string, unknown>)) {
    if (!ACCOUNT_KEY_RE.test(key) || !Array.isArray(order)) continue;
    orders[key] = normalizeOrder(order.filter((id): id is string => typeof id === "string"));
  }
  return orders;
}

function validatePerson(value: unknown): StoredPerson {
  if (!value || typeof value !== "object") throw new StoreError("A person record is invalid");
  const person = value as Record<string, unknown>;
  const id = stringField(person.id, 64);
  if (!id || !PERSON_IDS.includes(id as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person id");
  const name = cleanText(person.name, 40);
  if (!name) throw new StoreError("A person needs a name");
  const message = typeof person.message === "string" ? cleanText(person.message, 140) : "";
  const interruptibility = interruptField(person.interruptibility);
  if (!interruptibility) throw new StoreError("Interruptibility is invalid");
  const showNext = person.showNext === undefined ? true : person.showNext;
  if (typeof showNext !== "boolean") throw new StoreError("showNext is invalid");
  const background = backgroundField(person.background);
  if (!background) throw new StoreError("Background is invalid");
  if (!Array.isArray(person.presets) || person.presets.length > MAX_PRESETS) throw new StoreError("Presets are invalid");
  const presets = person.presets.map((preset) => {
    const parsed = presetField(preset);
    if (!parsed) throw new StoreError("A preset is invalid");
    return parsed;
  });
  if (!Array.isArray(person.events) || person.events.length > 80) throw new StoreError("Day events are invalid");
  // Example blocks from older data are dropped. A day now starts empty.
  const events = person.events.filter(notExample).map((event) => {
    const parsed = eventField(event, true);
    if (!parsed) throw new StoreError("A day event is invalid");
    return parsed;
  });
  // Records saved before routines existed have none, and no timer meant "keep the status".
  const legacy = person.routines === undefined;
  const routines = legacy ? { weekday: [], weekend: [] } : routinesField(person.routines);
  if (!routines) throw new StoreError("Routines are invalid");
  const calendarPriority = person.calendarPriority === "blocks" ? "blocks" : "calendar";
  const calendarUrl = typeof person.calendarUrl === "string" ? person.calendarUrl.trim().slice(0, 500) : "";
  const googleEmail = optionalText(person.googleEmail, 120);
  const googleSub = optionalText(person.googleSub, 80);
  const googleRefreshToken = optionalSecret(person.googleRefreshToken);
  const googleAccessToken = optionalSecret(person.googleAccessToken);
  const googleAccessTokenExpiresAt = stampField(person.googleAccessTokenExpiresAt === undefined ? null : person.googleAccessTokenExpiresAt);
  const googleScopes = typeof person.googleScopes === "string" ? person.googleScopes.slice(0, 500) : "";
  const photosPickerSessionId = optionalText(person.photosPickerSessionId, 200);
  if (googleEmail === undefined || googleSub === undefined || googleRefreshToken === undefined || googleAccessToken === undefined) {
    throw new StoreError("A Google account field is invalid");
  }
  if (googleAccessTokenExpiresAt === undefined || photosPickerSessionId === undefined) throw new StoreError("A Google account field is invalid");
  const calendarError =
    person.calendarError === null ? null : typeof person.calendarError === "string" ? cleanText(person.calendarError, 160) : null;
  const calendarLoadedAt = stampField(person.calendarLoadedAt);
  const updatedAt = stampField(person.updatedAt);
  const statusSetAt = person.statusSetAt === undefined ? null : stampField(person.statusSetAt);
  const statusExpiresAt = person.statusExpiresAt === undefined ? null : stampField(person.statusExpiresAt);
  if (calendarLoadedAt === undefined || updatedAt === undefined || statusSetAt === undefined || statusExpiresAt === undefined) {
    throw new StoreError("A timestamp is invalid");
  }
  const defaultMessage = person.defaultMessage === undefined ? "Open" : cleanText(person.defaultMessage, 140);
  const defaultInterruptibility =
    person.defaultInterruptibility === undefined ? "available" : interruptField(person.defaultInterruptibility);
  if (!defaultInterruptibility) throw new StoreError("Default interruptibility is invalid");
  const defaultDurationMinutes = durationField(person.defaultDurationMinutes) ?? (legacy ? 60 : null);
  return {
    id,
    name,
    message,
    interruptibility,
    calendarPriority,
    showNext,
    hiddenFrom: hiddenFromField(person.hiddenFrom, id) ?? [],
    background,
    presets,
    events,
    routines,
    calendarUrl,
    calendarError,
    calendarLoadedAt,
    updatedAt,
    statusSetAt,
    statusExpiresAt,
    statusEndChosen: person.statusEndChosen === true && statusExpiresAt !== null,
    statusNote: cleanText(person.statusNote, MAX_NOTE),
    defaultMessage,
    defaultInterruptibility,
    defaultDurationMinutes,
    ...plannedNext(person),
    googleEmail,
    googleSub,
    googleRefreshToken,
    googleAccessToken,
    googleAccessTokenExpiresAt,
    googleScopes,
    photosPickerSessionId,
  };
}

function notExample(event: unknown): boolean {
  return !event || typeof event !== "object" || (event as { source?: unknown }).source !== "example";
}

/** Other people in the household, each once. Null when the list is not one. */
export function hiddenFromField(value: unknown, self: string): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === self || !PERSON_IDS.includes(item as (typeof PERSON_IDS)[number])) return null;
    if (!ids.includes(item)) ids.push(item);
  }
  return ids;
}

export const MAX_ROUTINE_BLOCKS = 24;

export function blockField(value: unknown): Block | null {
  if (!value || typeof value !== "object") return null;
  const block = value as Record<string, unknown>;
  if (typeof block.id !== "string" || !ID_RE.test(block.id)) return null;
  const text = cleanText(block.text, 140);
  const interruptibility = interruptField(block.interruptibility);
  if (!text || !interruptibility) return null;
  if (typeof block.startTime !== "string" || !TIME_RE.test(block.startTime)) return null;
  if (typeof block.endTime !== "string" || !TIME_RE.test(block.endTime)) return null;
  if (block.startTime === block.endTime) return null;
  const note = cleanText(block.note, MAX_NOTE);
  return { id: block.id, text, interruptibility, startTime: block.startTime, endTime: block.endTime, ...(note ? { note } : {}) };
}

export function routinesField(value: unknown): Routines | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const list = (raw: unknown): Block[] | null => {
    if (!Array.isArray(raw) || raw.length > MAX_ROUTINE_BLOCKS) return null;
    const blocks: Block[] = [];
    for (const item of raw) {
      const parsed = blockField(item);
      if (!parsed || blocks.some((block) => block.id === parsed.id)) return null;
      blocks.push(parsed);
    }
    return blocks;
  };
  const weekday = list(record.weekday);
  const weekend = list(record.weekend);
  if (!weekday || !weekend) return null;
  return { weekday, weekend };
}

function durationField(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10080) {
    throw new StoreError("Default duration is invalid");
  }
  return value;
}

function optionalText(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const cleaned = cleanText(value, max);
  return cleaned || null;
}

function optionalSecret(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 4000) return undefined;
  return trimmed;
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function backgroundField(value: unknown): Person["background"] | null {
  if (!value || typeof value !== "object") return null;
  const background = value as { color?: unknown; image?: unknown };
  if (typeof background.color !== "string" || !COLOR_RE.test(background.color)) return null;
  let image: string | null = null;
  if (background.image === "stored") image = "stored";
  else if (background.image != null) {
    if (typeof background.image !== "string" || background.image.length > 500_000 || !IMAGE_RE.test(background.image)) return null;
    image = background.image;
  }
  const imageName = image ? photoName((value as { imageName?: unknown }).imageName) : null;
  return { color: background.color.toLowerCase(), image, imageName };
}

/** Keep only the file's own name, never a folder path from the phone. */
export function photoName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return cleanText(value.split(/[\\/]/).pop() ?? "", 120) || null;
}

function plannedNext(
  person: Record<string, unknown>,
): Pick<StoredPerson, "nextMessage" | "nextInterruptibility" | "nextAt" | "nextEndsAt" | "nextNote"> {
  const nextMessage = person.nextMessage === undefined || person.nextMessage === null ? null : cleanText(person.nextMessage, 140);
  if (person.nextMessage !== undefined && person.nextMessage !== null && typeof person.nextMessage !== "string") {
    throw new StoreError("Next status is invalid");
  }
  const nextInterruptibility =
    person.nextInterruptibility === undefined || person.nextInterruptibility === null
      ? null
      : interruptField(person.nextInterruptibility);
  if (person.nextInterruptibility != null && person.nextInterruptibility !== undefined && !nextInterruptibility) {
    throw new StoreError("Next availability is invalid");
  }
  const nextAt = person.nextAt === undefined ? null : stampField(person.nextAt);
  if (nextAt === undefined) throw new StoreError("Next time is invalid");
  if (!nextMessage || !nextInterruptibility || !nextAt) {
    return { nextMessage: null, nextInterruptibility: null, nextAt: null, nextEndsAt: null, nextNote: "" };
  }
  const typedEnd = person.nextEndsAt == null ? null : stampField(person.nextEndsAt);
  const nextEndsAt = typedEnd && Date.parse(typedEnd) > Date.parse(nextAt) ? typedEnd : null;
  return { nextMessage, nextInterruptibility, nextAt, nextEndsAt, nextNote: cleanText(person.nextNote, MAX_NOTE) };
}

/** Older presets stored a button label and a separate status phrase. The button text is the one string. */
export function presetField(value: unknown): Person["presets"][number] | null {
  if (!value || typeof value !== "object") return null;
  const preset = value as Record<string, unknown>;
  if (typeof preset.id !== "string" || !ID_RE.test(preset.id)) return null;
  const interruptibility = interruptField(preset.interruptibility);
  if (!interruptibility) return null;
  const label = cleanText(preset.label, 140);
  const text = cleanText(preset.text, 140);
  const message = cleanText(preset.message, 140);
  const chosen = label || text || message;
  if (!chosen) return null;
  return { id: preset.id, text: chosen, interruptibility };
}

export function presetRecordUsesOneText(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const preset = value as Record<string, unknown>;
  if (!cleanText(preset.text, 140)) return false;
  return !("label" in preset) && !("message" in preset);
}

export function householdPresetsUseOneText(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const people = (data as { people?: unknown }).people;
  if (!Array.isArray(people)) return false;
  return people.every((person) => {
    if (!person || typeof person !== "object") return false;
    const presets = (person as { presets?: unknown }).presets;
    return Array.isArray(presets) && presets.every(presetRecordUsesOneText);
  });
}

export function eventField(value: unknown, allowGoogle: boolean): DayEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as Record<string, unknown>;
  if (typeof event.id !== "string" || !ID_RE.test(event.id)) return null;
  const title = cleanText(event.title, 140);
  if (!title) return null;
  if (event.source !== "manual" && !(allowGoogle && event.source === "google")) return null;
  if (typeof event.allDay !== "boolean") return null;
  const interruptibility = event.interruptibility === null ? null : interruptField(event.interruptibility);
  if (event.interruptibility !== null && !interruptibility) return null;
  const date = nullableDate(event.date);
  const endDate = nullableDate(event.endDate);
  const startTime = nullableTime(event.startTime);
  const endTime = nullableTime(event.endTime);
  const start = nullableIso(event.start);
  const end = nullableIso(event.end);
  if (date === undefined || endDate === undefined || startTime === undefined || endTime === undefined || start === undefined || end === undefined) {
    return null;
  }
  // An end before the start means the block ends the next day.
  if (startTime && endTime && endTime === startTime && !event.allDay) return null;
  const note = event.source === "manual" ? cleanText(event.note, MAX_NOTE) : "";
  const replaces = event.source === "manual" && typeof event.replaces === "string" && ID_RE.test(event.replaces) ? event.replaces : null;
  return {
    id: event.id,
    title,
    allDay: event.allDay,
    interruptibility: interruptibility ?? null,
    source: event.source,
    date,
    endDate,
    startTime,
    endTime,
    start,
    end,
    ...(note ? { note } : {}),
    ...(replaces ? { replaces } : {}),
  };
}

/**
 * Fresh calendar events keep the availability the person picked on the same event before.
 * The same event is the same title, start, and end, since calendar ids are not stable between loads.
 */
export function keepCalendarChoices(before: DayEvent[], fresh: DayEvent[]): DayEvent[] {
  const key = (event: DayEvent) => `${event.title}|${event.start}|${event.end}`;
  const picked = new Map<string, Person["interruptibility"]>();
  for (const event of before) {
    if (event.source === "google" && !event.allDay && event.interruptibility) picked.set(key(event), event.interruptibility);
  }
  return fresh.map((event) => {
    const interruptibility = event.source === "google" && !event.allDay ? picked.get(key(event)) : undefined;
    return interruptibility ? { ...event, interruptibility } : event;
  });
}

function interruptField(value: unknown): Person["interruptibility"] | null {
  if (value === "available" || value === "busy" || value === "dnd") return value;
  return null;
}

function stringField(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function nullableDate(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && DATE_RE.test(value)) return value;
  return undefined;
}

function nullableTime(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string" && TIME_RE.test(value)) return value;
  return undefined;
}

function nullableIso(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

function stampField(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}
