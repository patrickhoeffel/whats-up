import { RELEASE_PATH, initFirestore } from "./firestore.ts";

/** Shown before any deploy. The last number is the build, and only a deploy advances it. */
export const BASE_VERSION = "1.0.0";

export type ReleaseBook = {
  /** Next build number to hand out. The first deploy gets 1, which displays as 1.0.1. */
  nextBuild: number;
  byRevision: Record<string, number>;
};

export const INITIAL_RELEASE: ReleaseBook = { nextBuild: 1, byRevision: {} };

let displayed = BASE_VERSION;

export function appVersion(): string {
  return displayed;
}

/** Build 0 is the undeployed source. Deploy builds start at 1. */
export function formatVersion(build: number): string {
  if (!Number.isInteger(build) || build < 0) return BASE_VERSION;
  return `1.0.${build}`;
}

/**
 * Assigns a build number to one Cloud Run revision. Repeating the same revision
 * returns the number it already has, so extra instances and restarts do not bump it.
 */
export function assignBuild(book: ReleaseBook, revision: string): { book: ReleaseBook; build: number } {
  const existing = book.byRevision[revision];
  if (existing != null) return { book, build: existing };
  const build = book.nextBuild;
  return {
    build,
    book: {
      nextBuild: build + 1,
      byRevision: { ...book.byRevision, [revision]: build },
    },
  };
}

export function parseReleaseBook(value: unknown): ReleaseBook {
  if (!value || typeof value !== "object") return { ...INITIAL_RELEASE, byRevision: {} };
  const raw = value as { nextBuild?: unknown; byRevision?: unknown };
  const nextBuild =
    typeof raw.nextBuild === "number" && Number.isInteger(raw.nextBuild) && raw.nextBuild >= 1
      ? raw.nextBuild
      : 1;
  const byRevision: Record<string, number> = {};
  if (raw.byRevision && typeof raw.byRevision === "object") {
    for (const [revision, build] of Object.entries(raw.byRevision)) {
      if (typeof build === "number" && Number.isInteger(build) && build >= 1) byRevision[revision] = build;
    }
  }
  return { nextBuild, byRevision };
}

/**
 * Local runs have no Cloud Run revision, so they stay on 1.0.0.
 * `gcloud run deploy --source` and the GitHub deploy both start a new revision,
 * and that revision claims the next build number once.
 */
export async function loadAppVersion(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const revision = env.K_REVISION?.trim();
  if (!revision) {
    displayed = formatVersion(0);
    return displayed;
  }
  try {
    const build = await claimDeployBuild(revision);
    displayed = formatVersion(build);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error("Could not record this deploy's version. Showing 1.0.0.");
    displayed = formatVersion(0);
  }
  return displayed;
}

async function claimDeployBuild(revision: string): Promise<number> {
  const firestore = initFirestore();
  const ref = firestore.doc(RELEASE_PATH);
  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const book = parseReleaseBook(snap.exists ? snap.data() : undefined);
    const assigned = assignBuild(book, revision);
    if (assigned.book !== book) {
      tx.set(ref, { nextBuild: assigned.book.nextBuild, byRevision: assigned.book.byRevision });
    }
    return assigned.build;
  });
}
