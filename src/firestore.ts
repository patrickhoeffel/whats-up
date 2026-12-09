import { normalizeOrder } from "./order.ts";
import { applyDueNext, revertExpiredStatuses, stampMissingStatusTimes } from "./status.ts";
import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import type { ServiceAccount } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { backgroundField, defaultHousehold, householdPresetsUseOneText, StoreError, toPublic, validateStored, validateViewerBackgrounds } from "./store.ts";
import type { Store } from "./store.ts";
import type { Background, Household, StoredHousehold, StoredPerson } from "./types.ts";
import { PERSON_IDS } from "./types.ts";

const META_PATH = "household/meta";
export const RELEASE_PATH = "household/release";
const PERSON_BYTES = 900_000;

export function createFirestoreStore(): Store {
  let db: Firestore | null = null;
  const projectLabel = projectLabelFromEnv();

  const database = (): Firestore => {
    if (!db) db = initFirestore();
    return db;
  };

  const personPath = (id: string) => `people/${id}`;

  async function ensureSeeded(): Promise<void> {
    const firestore = database();
    const metaRef = firestore.doc(META_PATH);
    const existing = await metaRef.get();
    if (existing.exists) return;
    const initial = defaultHousehold();
    await firestore.runTransaction(async (tx) => {
      const current = await tx.get(metaRef);
      if (current.exists) return;
      tx.set(metaRef, { version: 1, revision: initial.revision, viewerOrders: initial.viewerOrders });
      for (const person of initial.people) tx.set(firestore.doc(personPath(person.id)), personDocument(person));
    });
  }

  async function readStored(): Promise<StoredHousehold> {
    await ensureSeeded();
    const firestore = database();
    const meta = await firestore.doc(META_PATH).get();
    const snaps = await Promise.all(PERSON_IDS.map((id) => firestore.doc(personPath(id)).get()));
    if (!meta.exists || snaps.some((snap) => !snap.exists)) {
      throw new StoreError("Firestore is missing part of the household. Check the household and people documents.");
    }
    const rawPeople = snaps.map((snap) => snap.data());
    const presetsChanged = !householdPresetsUseOneText({ people: rawPeople });
    const data = validateStored({
      version: 1,
      revision: meta.get("revision"),
      people: rawPeople,
      viewerOrders: meta.get("viewerOrders") ?? {},
    });
    const now = new Date();
    const expired = revertExpiredStatuses(data.people, now);
    const appliedNext = applyDueNext(data.people, now);
    const stamped = stampMissingStatusTimes(data.people, now);
    if (expired || appliedNext || stamped || presetsChanged) {
      data.revision += 1;
      const batch = firestore.batch();
      batch.set(firestore.doc(META_PATH), { version: 1, revision: data.revision, viewerOrders: data.viewerOrders });
      for (const person of data.people) batch.set(firestore.doc(personPath(person.id)), personDocument(person));
      await batch.commit();
    }
    return data;
  }

  return {
    kind: "firestore",
    location: `Cloud Firestore${projectLabel}`,
    async getPublic(): Promise<Household> {
      return toPublic(await readStored());
    },
    readStored,
    async update(mutator): Promise<Household> {
      await ensureSeeded();
      const firestore = database();
      const metaRef = firestore.doc(META_PATH);
      const personRefs = PERSON_IDS.map((id) => firestore.doc(personPath(id)));
      return firestore.runTransaction(async (tx) => {
        const meta = await tx.get(metaRef);
        const snaps = await Promise.all(personRefs.map((ref) => tx.get(ref)));
        if (!meta.exists || snaps.some((snap) => !snap.exists)) {
          throw new StoreError("Firestore is missing part of the household. Check the household and people documents.");
        }
        const data = validateStored({
          version: 1,
          revision: meta.get("revision"),
          people: snaps.map((snap) => snap.data()),
          viewerOrders: meta.get("viewerOrders") ?? {},
        });
        const draft = structuredClone(data);
        const now = new Date();
        revertExpiredStatuses(draft.people, now);
        applyDueNext(draft.people, now);
        stampMissingStatusTimes(draft.people, now);
        mutator(draft);
        draft.revision += 1;
        const validated = validateStored(draft);
        tx.set(metaRef, { version: 1, revision: validated.revision, viewerOrders: validated.viewerOrders });
        for (const person of validated.people) tx.set(firestore.doc(personPath(person.id)), personDocument(person));
        return toPublic(validated);
      });
    },
    async getViewerOrder(accountKey) {
      const data = await readStored();
      return data.viewerOrders[accountKey] ?? null;
    },
    async setViewerOrder(accountKey, order) {
      const saved = normalizeOrder(order);
      await ensureSeeded();
      const firestore = database();
      const metaRef = firestore.doc(META_PATH);
      await firestore.runTransaction(async (tx) => {
        const meta = await tx.get(metaRef);
        const current = meta.get("viewerOrders");
        const viewerOrders = current && typeof current === "object" ? { ...(current as Record<string, string[]>) } : {};
        viewerOrders[accountKey] = saved;
        tx.set(
          metaRef,
          { version: meta.get("version") ?? 1, revision: meta.get("revision") ?? 1, viewerOrders },
          { merge: true },
        );
      });
      return saved;
    },
    async getViewerBackgrounds(accountKey) {
      await ensureSeeded();
      const snap = await database().doc(viewerBackgroundPath(accountKey)).get();
      if (!snap.exists) return null;
      return validateViewerBackgrounds({ [accountKey]: snap.get("backgrounds") })[accountKey] ?? {};
    },
    async getPersonImage(personId) {
      if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person");
      const snap = await database().doc(backgroundImagePath(personId)).get();
      if (!snap.exists) return null;
      const raw = snap.get("jpeg");
      if (typeof raw !== "string" || !raw) return null;
      const bytes = Buffer.from(raw, "base64");
      if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
      return bytes;
    },
    async setPersonImage(personId, jpeg) {
      if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person");
      const ref = database().doc(backgroundImagePath(personId));
      if (!jpeg) {
        await ref.delete().catch(() => undefined);
        return;
      }
      if (jpeg.length > 400_000 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new StoreError("That photo is too big to save. Try a smaller one.");
      await ref.set({ jpeg: jpeg.toString("base64") });
    },
    async setViewerBackground(accountKey, personId, background) {
      if (!PERSON_IDS.includes(personId as (typeof PERSON_IDS)[number])) throw new StoreError("Unknown person");
      const parsed = background === null ? null : backgroundField(background);
      if (background !== null && !parsed) throw new StoreError("Background is invalid");
      await ensureSeeded();
      const ref = database().doc(viewerBackgroundPath(accountKey));
      let saved: Record<string, Background> = {};
      await database().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const current = snap.exists ? validateViewerBackgrounds({ [accountKey]: snap.get("backgrounds") })[accountKey] ?? {} : {};
        const next = { ...current };
        if (parsed === null) delete next[personId];
        else next[personId] = parsed;
        const payload = { backgrounds: next };
        if (Buffer.byteLength(JSON.stringify(payload)) > PERSON_BYTES) {
          throw new StoreError("That update is too large for Firestore. Use a smaller photo.");
        }
        tx.set(ref, payload);
        saved = next;
      });
      return saved;
    },
  };
}

function viewerBackgroundPath(accountKey: string): string {
  return `viewerBackgrounds/${accountKey}`;
}

function backgroundImagePath(personId: string): string {
  return `backgrounds/${personId}`;
}

function personDocument(person: StoredPerson): StoredPerson {
  const size = Buffer.byteLength(JSON.stringify(person));
  if (size > PERSON_BYTES) {
    throw new StoreError("That update is too large for Firestore. Use a smaller photo.");
  }
  return person;
}

function projectLabelFromEnv(): string {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { project_id?: unknown };
      if (typeof parsed.project_id === "string" && parsed.project_id) return ` project ${parsed.project_id}`;
    } catch {
      return "";
    }
  }
  const project = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
  return project ? ` project ${project}` : "";
}

export function initFirestore(): Firestore {
  if (getApps().length === 0) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
    if (raw) {
      let parsed: { project_id?: string; client_email?: string; private_key?: string };
      try {
        parsed = JSON.parse(raw) as { project_id?: string; client_email?: string; private_key?: string };
      } catch {
        throw new StoreError("FIREBASE_SERVICE_ACCOUNT is not valid JSON.");
      }
      if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
        throw new StoreError("FIREBASE_SERVICE_ACCOUNT must include project_id, client_email, and private_key.");
      }
      const account: ServiceAccount = {
        projectId: parsed.project_id,
        clientEmail: parsed.client_email,
        privateKey: parsed.private_key,
      };
      initializeApp({ credential: cert(account), projectId: parsed.project_id });
    } else {
      const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
      initializeApp({
        credential: applicationDefault(),
        ...(projectId ? { projectId } : {}),
      });
    }
  }
  return getFirestore();
}
