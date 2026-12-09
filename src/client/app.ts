import { overrideShowsDot, viewerBackgroundScope } from "../background.ts";
import { applyPersonOrder, normalizeOrder } from "../order.ts";
import { buildAgenda, displayedStatus, formatMinutes, localYmd, prefersDarkInk, upcomingChange } from "../schedule.ts";
import { normalizeStatusText, repairCopiedPresets } from "../status.ts";
import { INTERRUPT_ORDER } from "../types.ts";
import type { Background, DayEvent, Household, Interruptibility, Person, Preset } from "../types.ts";

const DEVICE_KEY = "household-device-v1";
const ORDER_BOOK_KEY = "whatsup-viewer-order-v1";
const BACKGROUND_BOOK_KEY = "whatsup-viewer-backgrounds-v1";
const SWATCHES = ["#3ea2b1", "#d17d83", "#41a777", "#d29d22", "#5e9bc9", "#bc7fc6", "#40a49a", "#d6856c"];
const ASLEEP = { label: "Asleep", message: "Asleep", interruptibility: "dnd" as const };

const INTERRUPT: Record<Interruptibility, { label: string; short: string }> = {
  available: { label: "Available", short: "Available" },
  busy: { label: "Busy", short: "Busy" },
  dnd: { label: "Do not disturb", short: "DND" },
};

type DevicePrefs = {
  vibrate: boolean;
  hour12: boolean | null;
};

const app = document.querySelector<HTMLElement>("#app");
if (!app) throw new Error("Missing #app");

let state: Household | null = null;
let pending: Household | null = null;
let expandedId: string | null = null;
let editingPresets = false;
let editingEventId: string | null = null;
let banner: string | null = null;
let offline = false;
let loadError: string | null = null;
let rendering = false;
let committing = false;
let saves = 0;
let saveSeq = 0;
let queue: Promise<void> = Promise.resolve();
let lastSig = "";
let pickerTimer = 0;
let pickerPersonId: string | null = null;
let pickerOverrideFor: string | null = null;
const timers = new Map<string, number>();
const debounced = new Map<string, () => void>();

type SessionInfo = {
  version: string;
  oauthConfigured: boolean;
  cloudRun: boolean;
  personId: string | null;
  mode: "google" | "dev" | null;
  email: string | null;
  accountKey: string | null;
  people: Array<{ id: string; name: string }>;
};

let session: SessionInfo = {
  version: "1.0.0",
  oauthConfigured: false,
  cloudRun: false,
  personId: null,
  mode: null,
  email: null,
  accountKey: null,
  people: [],
};
let viewerOrder: string[] | null = null;
let viewerBackgrounds: Record<string, Background> = {};
let editingOrder = false;
let dragId: string | null = null;
let dragPointer: number | null = null;
let statusEditId: string | null = null;
let statusEditTarget: "now" | "next" = "now";
let holdWantsNext = false;
let holdTimer = 0;
let holdPointer: number | null = null;
let holdStartX = 0;
let holdStartY = 0;
let suppressClick = false;
let pullPointer: number | null = null;
let pullStartX = 0;
let pullStartY = 0;
let pullReady = false;
let refreshing = false;

app.addEventListener("click", onClick);
app.addEventListener("change", onChange);
app.addEventListener("input", onInput);
app.addEventListener("submit", onSubmit);
app.addEventListener("focusout", () => {
  if (!rendering) flushDebounce();
});
document.addEventListener("keydown", onKeyDown);
app.addEventListener("pointerdown", onPointerDown);
app.addEventListener("pointermove", onPointerMove);
app.addEventListener("pointerup", onPointerUp);
app.addEventListener("pointercancel", onPointerUp);

void boot();

async function boot(): Promise<void> {
  try {
    session = await api<SessionInfo>("/api/session");
    await loadViewerOrder();
    await loadViewerBackgrounds();
    const authError = new URLSearchParams(location.search).get("auth");
    if (authError) {
      banner = authMessage(authError);
      history.replaceState({}, "", "/");
    }
    if (boardLocked()) {
      state = null;
      loadError = null;
      render();
      return;
    }
    loadError = null;
    adoptServerHousehold(await api<Household>("/api/household"), true);
    if (state) noteSnapshot(state, true);
    const me = state?.people.find((person) => person.id === session.personId);
    if (me && (me.hasCalendar || me.calendarConnected)) void refreshCalendar(me.id);
  } catch {
    loadError = "The household server isn't responding.";
    render();
  }
}

async function refreshBoard(): Promise<void> {
  await loadViewerBackgrounds();
  const next = await api<Household>("/api/household");
  noteSnapshot(next, false);
  adoptServerHousehold(next, true);
  pending = null;
  offline = false;
  const me = next.people.find((person) => person.id === session.personId);
  if (me && (me.hasCalendar || me.calendarConnected)) await refreshCalendar(me.id);
}

async function refreshFromServer(): Promise<void> {
  if (refreshing || boardLocked() || !state) return;
  refreshing = true;
  render();
  try {
    await refreshBoard();
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "Couldn't refresh.");
  } finally {
    refreshing = false;
    render();
  }
}

function onPointerDown(event: PointerEvent): void {
  if (editingOrder) {
    const handle = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-drag-handle]") : null;
    const bar = handle?.closest<HTMLElement>("[data-person]");
    if (!handle || !bar?.dataset.person) return;
    dragId = bar.dataset.person;
    dragPointer = event.pointerId;
    handle.setPointerCapture(event.pointerId);
    bar.classList.add("dragging");
    event.preventDefault();
    return;
  }
  armPull(event);
  if (!(event.target instanceof Element)) return;
  if (event.target.closest(".status-rail, .panel, .status-edit, .who, [data-drag-handle]")) return;
  const bar = event.target.closest<HTMLElement>(".bar");
  if (!bar?.dataset.person || bar.dataset.person !== session.personId) return;
  holdPointer = event.pointerId;
  holdStartX = event.clientX;
  holdStartY = event.clientY;
  holdWantsNext = event.target.closest(".next") !== null;
  window.clearTimeout(holdTimer);
  const personId = bar.dataset.person;
  const wantsNext = holdWantsNext;
  holdTimer = window.setTimeout(() => {
    holdTimer = 0;
    suppressClick = true;
    pullPointer = null;
    pullReady = false;
    persistDialogEdits(true);
    persistPendingCreates();
    flushDebounce();
    statusEditId = personId;
    statusEditTarget = wantsNext ? "next" : "now";
    expandedId = null;
    editingPresets = false;
    editingEventId = null;
    render();
  }, 450);
}

function armPull(event: PointerEvent): void {
  if (event.pointerType !== "touch" || editingOrder || dragId || refreshing || boardLocked() || !state) return;
  const target = event.target instanceof Element ? event.target : null;
  const panel = target?.closest<HTMLElement>(".panel");
  if (panel && panel.scrollTop > 0) return;
  if (target?.closest("input, textarea, select")) return;
  pullPointer = event.pointerId;
  pullStartX = event.clientX;
  pullStartY = event.clientY;
  pullReady = false;
}

function onPointerMove(event: PointerEvent): void {
  if (pullPointer === event.pointerId && !editingOrder && !dragId) {
    const dx = event.clientX - pullStartX;
    const dy = event.clientY - pullStartY;
    if (dy > 36 && dy > Math.abs(dx) * 1.5) {
      pullReady = true;
      cancelHold();
    } else if (dy < 10 || Math.abs(dx) > dy) {
      pullReady = false;
    }
  }
  if (holdPointer === event.pointerId) {
    const dx = event.clientX - holdStartX;
    const dy = event.clientY - holdStartY;
    if (dx * dx + dy * dy > 14 * 14) cancelHold();
  }
  if (!dragId || event.pointerId !== dragPointer) return;
  const board = document.querySelector(".board");
  const dragging = board?.querySelector<HTMLElement>(`[data-person="${CSS.escape(dragId)}"]`);
  if (!board || !dragging) return;
  event.preventDefault();
  const bars = Array.from(board.querySelectorAll<HTMLElement>(".bar"));
  let placed = false;
  for (const bar of bars) {
    if (bar === dragging) continue;
    const rect = bar.getBoundingClientRect();
    if (event.clientY < rect.top + rect.height / 2) {
      board.insertBefore(dragging, bar);
      placed = true;
      break;
    }
  }
  if (!placed) board.appendChild(dragging);
}

function cancelHold(): void {
  window.clearTimeout(holdTimer);
  holdTimer = 0;
  holdPointer = null;
}

function onPointerUp(event: PointerEvent): void {
  if (pullPointer === event.pointerId) {
    const dx = event.clientX - pullStartX;
    const dy = event.clientY - pullStartY;
    const fire = pullReady && dy >= 72 && dy > Math.abs(dx) * 1.5 && !editingOrder && !dragId;
    pullPointer = null;
    pullReady = false;
    if (fire) {
      suppressClick = true;
      void refreshFromServer();
    }
  }
  if (holdPointer === event.pointerId) cancelHold();
  if (dragPointer === null || event.pointerId !== dragPointer) return;
  const ids = Array.from(document.querySelectorAll<HTMLElement>(".board .bar"))
    .map((bar) => bar.dataset.person ?? "")
    .filter((id) => id.length > 0);
  document.querySelector(".bar.dragging")?.classList.remove("dragging");
  dragId = null;
  dragPointer = null;
  void persistOrder(ids);
}

async function loadViewerOrder(): Promise<void> {
  viewerOrder = localOrder();
  if (session.mode !== "google" || !session.accountKey) return;
  try {
    const remote = await api<{ order: string[] | null }>("/api/me/order");
    if (remote.order) {
      viewerOrder = normalizeOrder(remote.order);
      writeLocalOrder(viewerOrder);
    }
  } catch {
    /* keep the order saved on this device */
  }
}

async function persistOrder(ids: string[]): Promise<void> {
  viewerOrder = writeLocalOrder(ids);
  if (session.mode !== "google" || !session.accountKey) return;
  try {
    await api("/api/me/order", { method: "PUT", body: JSON.stringify({ order: viewerOrder }) });
  } catch {
    showBanner("Saved on this phone. It will sync to your Google account when the server can store it.");
  }
}

function localOrder(): string[] | null {
  const book = readOrderBook();
  if (session.mode === "google" && session.accountKey && book.accounts?.[session.accountKey]) {
    return normalizeOrder(book.accounts[session.accountKey]);
  }
  return book.device ? normalizeOrder(book.device) : null;
}

function writeLocalOrder(ids: string[]): string[] {
  const order = normalizeOrder(ids);
  const book = readOrderBook();
  if (session.mode === "google" && session.accountKey) book.accounts = { ...book.accounts, [session.accountKey]: order };
  else book.device = order;
  try {
    localStorage.setItem(ORDER_BOOK_KEY, JSON.stringify(book));
  } catch {
    /* private mode can refuse storage */
  }
  return order;
}

type BackgroundBook = {
  device?: Record<string, Background>;
  viewers?: Record<string, Record<string, Background>>;
  accounts?: Record<string, Record<string, Background>>;
};

async function loadViewerBackgrounds(): Promise<void> {
  viewerBackgrounds = localBackgrounds();
  if (session.mode !== "google" || !session.accountKey) return;
  try {
    const remote = await api<{ backgrounds: Record<string, Background> | null }>("/api/me/backgrounds");
    if (remote.backgrounds) {
      viewerBackgrounds = remote.backgrounds;
      writeLocalBackgrounds(viewerBackgrounds);
    }
  } catch {
    /* keep the backgrounds saved on this device */
  }
}

function setOverride(personId: string, background: Background | null, paint = true): void {
  if (session.personId === personId) return;
  if (background) viewerBackgrounds = { ...viewerBackgrounds, [personId]: background };
  else {
    const next = { ...viewerBackgrounds };
    delete next[personId];
    viewerBackgrounds = next;
  }
  writeLocalBackgrounds(viewerBackgrounds);
  if (paint) render();
  if (session.mode !== "google" || !session.accountKey) return;
  void api("/api/me/backgrounds", {
    method: "PUT",
    body: JSON.stringify({ personId, background }),
  }).catch(() => showBanner("Saved on this phone. It will sync to your Google account when the server can store it."));
}

function shownBackground(person: Person): Background {
  if (session.personId === person.id) return person.background;
  return viewerBackgrounds[person.id] ?? person.background;
}

function localBackgrounds(): Record<string, Background> {
  const book = readBackgroundBook();
  const scope = viewerBackgroundScope(session);
  if (scope.kind === "account") return book.accounts?.[scope.id] ?? {};
  if (scope.kind === "viewer") return book.viewers?.[scope.id] ?? {};
  return book.device ?? {};
}

function writeLocalBackgrounds(backgrounds: Record<string, Background>): void {
  const book = readBackgroundBook();
  const scope = viewerBackgroundScope(session);
  if (scope.kind === "account") book.accounts = { ...book.accounts, [scope.id]: backgrounds };
  else if (scope.kind === "viewer") book.viewers = { ...book.viewers, [scope.id]: backgrounds };
  else book.device = backgrounds;
  try {
    localStorage.setItem(BACKGROUND_BOOK_KEY, JSON.stringify(book));
  } catch {
    /* private mode can refuse storage */
  }
}

function readBackgroundBook(): BackgroundBook {
  try {
    const raw = localStorage.getItem(BACKGROUND_BOOK_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as BackgroundBook;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readOrderBook(): { device?: string[]; accounts?: Record<string, string[]> } {
  try {
    const raw = localStorage.getItem(ORDER_BOOK_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { device?: string[]; accounts?: Record<string, string[]> };
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function authMessage(code: string): string {
  if (code === "denied") return "Google sign-in was cancelled.";
  if (code === "taken" || code === "already-linked") return "That person is already linked to a different Google account.";
  if (code === "unknown") return "That Google account is not part of this household.";
  if (code === "config") return "Google sign-in is not configured on this server.";
  if (code === "state") return "Google sign-in expired. Try again.";
  return "Google sign-in didn't finish.";
}

function isSelf(person: Person): boolean {
  return session.personId === person.id;
}

function canSetStatus(person: Person): boolean {
  if (!session.personId) return true;
  return isSelf(person) || person.allowOthersToSetStatus;
}

function shouldDeferRender(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("#app") && active.matches("input, textarea, select")) return true;
  if (editingPresets || editingEventId) return true;
  const title = document.querySelector<HTMLInputElement>('input[name="title"]');
  if (title?.value.trim()) return true;
  const calendar = document.querySelector<HTMLInputElement>('input[name="calendarUrl"]');
  if (calendar?.value.trim()) return true;
  return false;
}

function render(): void {
  if (!app) return;
  rendering = true;
  try {
    if (pending && state && !shouldDeferRender()) {
      noteSnapshot(pending, false);
      adoptServerHousehold(pending, false);
      pending = null;
    }
    const scroll = document.querySelector<HTMLElement>(".panel")?.scrollTop ?? 0;
    app.innerHTML = view();
    const panel = document.querySelector<HTMLElement>(".panel");
    if (panel) panel.scrollTop = scroll;
  } finally {
    rendering = false;
  }
}

function boardLocked(): boolean {
  if (session.cloudRun && !session.oauthConfigured) return true;
  if (session.oauthConfigured && session.mode !== "google") return true;
  return false;
}

function view(): string {
  if (session.cloudRun && !session.oauthConfigured && !loadError) return closedScreen();
  if (session.oauthConfigured && !session.personId && !loadError) return signInScreen();
  if (!state) {
    return `<main class="stage"><div class="board single">${
      loadError
        ? `<p class="solo">${esc(loadError)}</p><button class="btn" type="button" data-action="retry">Try again</button>`
        : `<p class="solo">Loading the household…</p>`
    }</div></main>`;
  }
  if (session.oauthConfigured && !session.personId) return signInScreen();
  const open = expandedId || statusEditId ? " has-open" : "";
  return `<main class="stage">
    <h1 class="sr-only">Household status</h1>
    ${identityBar()}
    ${refreshing ? `<p class="who-note" role="status">Refreshing…</p>` : ""}
    ${offline ? `<p class="offline" role="status">Can't reach the household server.</p>` : ""}
    ${editingOrder ? `<p class="who-note">Drag a handle to reorder. Only you see this order.</p>` : ""}
    ${session.personId && !editingOrder ? `<p class="who-note">Hold your bar, then tap a preset to set your status.</p>` : ""}
    <div class="board${open}${editingOrder ? " editing" : ""}">
      ${applyPersonOrder(state.people, viewerOrder).map((person) => personBar(person)).join("")}
    </div>
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </main>`;
}

function signInScreen(): string {
  return `<main class="stage">
    <div class="who">${appMark()}<span>Household</span>${versionMark()}</div>
    <div class="board single">
    <h1 class="solo">Sign in with Google</h1>
    <p class="hint">Use the Google account for your place on this board. An account that is not part of the household cannot open it.</p>
    <a class="btn" href="/api/auth/google/start">Sign in with Google</a>
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </div></main>`;
}

function closedScreen(): string {
  return `<main class="stage">
    <div class="who">${appMark()}<span>Household</span>${versionMark()}</div>
    <div class="board single">
    <h1 class="solo">Sign-in is not set up</h1>
    <p class="hint">This server is not configured for Google sign-in, so the board stays hidden.</p>
  </div></main>`;
}

function versionMark(): string {
  return `<span class="version">${esc(session.version || "1.0.0")}</span>`;
}

function appMark(): string {
  return `<img class="app-mark" src="/clock.svg" alt="" width="28" height="28">`;
}

function identityBar(): string {
  if (!session.oauthConfigured) {
    return `<div class="who">
      ${appMark()}
      <span>Google sign-in is not set up. This browser is ${esc(session.people.find((person) => person.id === session.personId)?.name || "everyone")}.</span>
      ${versionMark()}
      <span class="who-actions">
        ${session.people.map((person) => `<button type="button" data-action="dev-sign-in" data-person-choice="${esc(person.id)}">${esc(person.name)}</button>`).join("")}
        <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
        <button type="button" data-action="refresh-board">Refresh</button>
      </span>
    </div>`;
  }
  const name = session.people.find((person) => person.id === session.personId)?.name ?? "Signed in";
  return `<div class="who">
    ${appMark()}
    <span>${esc(name)}${session.email ? ` · ${esc(session.email)}` : ""}</span>
    ${versionMark()}
    <span class="who-actions">
      <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
      <button type="button" data-action="refresh-board">Refresh</button>
      <button type="button" data-action="sign-out">Sign out</button>
    </span>
  </div>`;
}

function personBar(person: Person): string {
  const now = new Date();
  const hour12 = effectiveHour12();
  const display = displayedStatus(person, now);
  const next = upcomingChange(person, now);
  const sheetOpen = expandedId === person.id;
  const popupOpen = statusEditId === person.id;
  const open = sheetOpen || popupOpen;
  const background = shownBackground(person);
  const painted = { ...person, background };
  const ink = barInk(painted);
  const message = display.message.trim();
  const since = person.statusSetAt ? formatSince(person.statusSetAt, hour12) : "";
  const dot = overrideShowsDot(person.background, viewerBackgrounds[person.id], session.personId === person.id);
  const nextInk = nextInkOf(painted);
  const showNext = person.showNext !== false;
  const showingSplit = showNext && !popupOpen && !sheetOpen;
  const nowFace = `<button class="now" type="button" data-action="toggle" aria-label="${esc(person.name)} now: ${esc(message || "No status")}, ${esc(INTERRUPT[display.interruptibility].label)}${since ? `, ${since}` : ""}. Show the day">
            ${showNext ? `<span class="kicker">Now</span>` : ""}
            ${display.fromCalendar ? `<p class="from-cal">From calendar</p>` : ""}
            <p class="message${message ? "" : " empty"}">${esc(message || "Add a status")}</p>
            ${since ? `<p class="when">${esc(since)}</p>` : ""}
          </button>`;
  const nextFace = showNext
    ? `<button class="next" type="button" data-action="toggle" data-next-ink="${nextInk}" style="${nextStyle(painted)}" aria-label="${esc(person.name)} next: ${esc(next ? `${next.message}, ${INTERRUPT[next.interruptibility].label}, ${formatAt(next.at, hour12)}` : "Nothing scheduled")}">
            <span class="next-copy">
              <span class="kicker">Next</span>
              <p class="message${next ? "" : " empty"}">${esc(next ? next.message : "Nothing scheduled")}</p>
              ${next ? `<p class="when">${esc(formatAt(next.at, hour12))}</p>` : ""}
            </span>
            ${next ? `<span class="next-mark" data-state="${next.interruptibility}" aria-hidden="true"><span class="glyph quiet">${icon(next.interruptibility)}</span></span>` : ""}
          </button>`
    : "";
  const availability = `<button class="status-rail" type="button" data-action="cycle" aria-label="${esc(person.name)}, ${esc(INTERRUPT[display.interruptibility].label)}. Change interruptibility">
      <span class="glyph">${icon(display.interruptibility)}</span>
      <span class="word">${esc(INTERRUPT[display.interruptibility].short)}</span>
    </button>`;
  const middle =
    popupOpen
      ? `${presetHoldPanel(person)}${availability}`
      : sheetOpen
        ? `${
            isSelf(person)
              ? panelHtml(person, now)
              : canSetStatus(person)
                ? othersStatusPanel(person, now)
                : readOnlyPanel(person, now)
          }${availability}`
        : showingSplit
          ? `<div class="now-side">${nowFace}${availability}</div>${nextFace}`
          : `${nowFace}${availability}`;
  return `<article class="bar${open ? " open" : ""}${showingSplit ? " split" : ""}" data-person="${esc(person.id)}" data-show-next="${showNext ? "true" : "false"}" data-state="${display.interruptibility}" data-ink="${ink}" style="${barStyle(painted)}">
    ${editingOrder ? `<button type="button" class="drag-handle" data-drag-handle aria-label="Drag ${esc(person.name)}"><i></i><i></i><i></i></button>` : ""}
    <button class="name-rail" type="button" data-action="toggle" aria-expanded="${sheetOpen ? "true" : "false"}" aria-label="${esc(person.name)}. ${sheetOpen ? "Close the day" : "Show the day"}"><span class="name-line"><span class="name-text">${esc(person.name)}</span>${dot ? `<span class="override-dot" aria-hidden="true"></span>` : ""}</span></button>
    ${middle}
  </article>`;
}

function panelHtml(person: Person, now: Date): string {
  const hour12 = effectiveHour12();
  const display = displayedStatus(person, now);
  const accent = safeColor(person.background.color);
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="Status" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <span class="section-label">Status</span>
      ${closeButton("collapse")}
    </div>
    ${
      display.fromCalendar
        ? `<p class="note">The bar is showing “${esc(display.message)}” from the calendar until that event ends.</p>`
        : ""
    }
    <div class="status-pair">
      <section class="status-col" data-side="now">
        <h3 class="section-label">Now</h3>
        <div class="chips">
          ${presetChoices(person, "apply-preset", { message: person.message, interruptibility: person.interruptibility })}
          <button class="chip plus" type="button" data-action="start-add-preset" aria-label="New preset">+</button>
          <div class="new-preset" hidden>
            <label class="field">Preset name
              <input data-field="new-preset-label" type="text" maxlength="24" placeholder="Name" enterkeyhint="done">
            </label>
            <p class="hint">It is added when you leave this field.</p>
          </div>
        </div>
        <label class="field">Status
          <input data-field="message" type="text" maxlength="140" value="${esc(person.message)}" placeholder="What are you doing?">
        </label>
        <div class="picks">
          ${interruptPicksInner("choose-now-interrupt", person.interruptibility)}
        </div>
        <label class="field">Starts at
          <input data-field="now-time" type="time" step="900" data-saved="${esc(nowStartValue(person.statusSetAt))}" value="${esc(nowStartValue(person.statusSetAt))}">
        </label>
      </section>
      <section class="status-col" data-side="next">
        <h3 class="section-label">Next</h3>
        <div class="chips">${presetChoices(person, "apply-next-preset", person.nextMessage ? { message: person.nextMessage, interruptibility: person.nextInterruptibility ?? "available" } : null)}</div>
        <label class="field">Status
          <input data-field="next-message" type="text" maxlength="140" value="${esc(person.nextMessage ?? "")}" placeholder="What comes next?">
        </label>
        <div class="picks">
          ${interruptPicksInner("choose-next-interrupt", person.nextInterruptibility ?? "available")}
        </div>
        <label class="field">Starts at
          <input data-field="next-time" type="time" step="900" value="${esc(quarterClock(nextTimeValue(person.nextAt)) ?? nextTimeValue(person.nextAt))}">
        </label>
        ${person.nextMessage ? `<button class="btn ghost" type="button" data-action="clear-next">Clear</button>` : ""}
      </section>
    </div>
    <p class="hint">Changes save as you go. Escape closes this.</p>
    <label class="check"><input data-field="show-next" type="checkbox" ${person.showNext !== false ? "checked" : ""}> <span>Show Next on my bar</span></label>
    <label class="check"><input data-field="allow-others" type="checkbox" ${person.allowOthersToSetStatus ? "checked" : ""}> <span>Others can set my status</span></label>
    <h3 class="section-label">Name on the bar</h3>
    <label class="field">Shown on the side
      <input data-field="name" type="text" maxlength="40" autocomplete="name" value="${esc(person.name)}">
    </label>
    <h3 class="section-label">Color</h3>
    ${backgroundControls(person.background, "shared", { google: person.hasPhotos, picking: pickerPersonId === person.id && !pickerOverrideFor })}
    ${person.googleEmail ? `<p class="hint">Google account ${esc(person.googleEmail)}. <button class="linkish" type="button" data-action="disconnect-google">Disconnect</button></p>` : ""}
    <details class="fold">
      <summary>Calendar</summary>
      <div class="day-head">
        <h3>Today</h3>
        <p class="day-title">${esc(dayLabel(now))}</p>
      </div>
      ${agendaHtml(person, now, hour12)}
      ${addForm(now)}
      ${calendarHtml(person, hour12)}
    </details>
    <details class="fold">
      <summary>Default status</summary>
      <label class="field">Message
        <input data-field="default-message" type="text" maxlength="140" value="${esc(person.defaultMessage)}" placeholder="Open">
      </label>
      ${interruptPicks("default-interrupt", person.defaultInterruptibility, "Default availability")}
      <label class="field">Revert after minutes
        <input data-field="default-duration" type="number" min="1" max="10080" inputmode="numeric" placeholder="Blank keeps the status" value="${person.defaultDurationMinutes ?? ""}">
      </label>
      <p class="hint">After this many minutes the status returns to the default. Blank means it stays.</p>
      ${presetsHtml(person)}
    </details>
    <div class="foot">
      <p class="hint">Shared on the household server, so the other phones see it.</p>
      <h3 class="section-label">This phone only</h3>
      <label class="check"><input data-device="vibrate" type="checkbox" ${loadPrefs().vibrate ? "checked" : ""}> <span>Vibrate when a status changes</span></label>
      <label class="check"><input data-device="hour24" type="checkbox" ${hour12 ? "" : "checked"}> <span>24-hour times</span></label>
    </div>
  </div>`;
}

function closeButton(action: string): string {
  return `<button class="dialog-x" type="button" data-action="${action}" aria-label="Close"><span aria-hidden="true">×</span></button>`;
}

function presetHoldPanel(person: Person): string {
  const nextMode = statusEditTarget === "next";
  const message = nextMode ? person.nextMessage ?? "" : person.message;
  const accent = safeColor(person.background.color);
  return `<div class="status-edit" role="dialog" aria-modal="true" aria-label="${nextMode ? "Set Next" : "Set Now"}" data-edit-target="${nextMode ? "next" : "now"}" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="status-edit-title">${nextMode ? "Set Next" : "Set Now"}</p>
      ${closeButton("close-status-edit")}
    </div>
    ${
      nextMode
        ? `<label class="field">Starts at
      <input data-field="edit-time" type="time" step="900" value="${esc(quarterClock(nextTimeValue(person.nextAt)) ?? nextTimeValue(person.nextAt))}">
    </label>`
        : ""
    }
    <div class="chips">${presetChoices(person, "use-status-choice", nextMode ? (person.nextMessage ? { message: person.nextMessage, interruptibility: person.nextInterruptibility ?? "available" } : null) : { message: person.message, interruptibility: person.interruptibility })}</div>
    <label class="field">${nextMode ? "Next status" : "Now status"}
      <input data-field="edit-text" type="text" maxlength="140" value="${esc(message)}" placeholder="${nextMode ? "What comes next?" : "What are you doing?"}">
    </label>
    <p class="hint">Changes save as you go. A preset returns you to the board.</p>
    ${nextMode && person.nextMessage ? `<button class="btn ghost" type="button" data-action="clear-next">Clear Next</button>` : ""}
  </div>`;
}

function hasAsleep(person: Person): boolean {
  return person.presets.some((preset) => preset.label.trim().toLowerCase() === "asleep" || preset.message.trim().toLowerCase() === "asleep");
}

function sameStatusText(a: string, b: string): boolean {
  return normalizeStatusText(a) === normalizeStatusText(b);
}

function shownPresets(person: Person): Preset[] {
  return repairCopiedPresets(person.presets);
}

/** At most one preset is the current status. A shared message does not light up every name. */
function selectedPresetId(
  presets: Array<{ id: string; label: string; message: string; interruptibility: Interruptibility }>,
  current: { message: string; interruptibility: Interruptibility } | null | undefined,
): string | null {
  const message = current?.message.replace(/\s+/g, " ").trim() ?? "";
  if (!current || !message) return null;
  const matches = presets.filter(
    (preset) => sameStatusText(preset.message, message) && preset.interruptibility === current.interruptibility,
  );
  if (!matches.length) return null;
  return (matches.find((preset) => sameStatusText(preset.label, message)) ?? matches[0]).id;
}

function presetChoices(
  person: Person,
  action = "apply-preset",
  current?: { message: string; interruptibility: Interruptibility } | null,
): string {
  const presets = shownPresets(person);
  const chosen = selectedPresetId(presets, current);
  const builtinSelected =
    !chosen &&
    !hasAsleep(person) &&
    !!current &&
    sameStatusText(current.message, ASLEEP.message) &&
    current.interruptibility === ASLEEP.interruptibility;
  const chips = presets.map((preset) => {
    const on = preset.id === chosen;
    return `<button class="chip${on ? " active" : ""}" type="button" data-action="${action}" data-preset="${esc(preset.id)}" data-message="${esc(preset.message)}" data-interrupt="${preset.interruptibility}">${esc(preset.label)}</button>`;
  });
  if (!hasAsleep(person)) {
    chips.push(
      `<button class="chip${builtinSelected ? " active" : ""}" type="button" data-action="${action}" data-builtin="asleep" data-message="${ASLEEP.message}" data-interrupt="${ASLEEP.interruptibility}">${ASLEEP.label}</button>`,
    );
  }
  return chips.join("");
}

function interruptPicks(action: string, selected: Interruptibility, label: string): string {
  return `<div class="picks" role="radiogroup" aria-label="${esc(label)}">
      ${interruptPicksInner(action, selected)}
    </div>`;
}

function interruptPicksInner(action: string, selected: Interruptibility): string {
  return INTERRUPT_ORDER.map((key) => {
    const on = selected === key;
    return `<button class="pick" type="button" data-action="${action}" data-value="${key}" role="radio" aria-checked="${on ? "true" : "false"}" aria-pressed="${on ? "true" : "false"}">${icon(key)}<span>${esc(INTERRUPT[key].label)}</span></button>`;
  }).join("");
}

function nextTimeValue(iso: string | null): string {
  const date = iso ? new Date(iso) : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) return "21:00";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function quarterClock(value: string): string | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  let hours = Number(match[1]);
  let minutes = Math.round(Number(match[2]) / 15) * 15;
  if (minutes === 60) {
    minutes = 0;
    hours = (hours + 1) % 24;
  }
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function nowStartValue(iso: string | null): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return "09:00";
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return quarterClock(clock) ?? "09:00";
}

function snapTimeField(input: HTMLInputElement): void {
  const snapped = quarterClock(input.value);
  if (snapped && snapped !== input.value) input.value = snapped;
}

function timeInputToIso(value: string): string | null {
  const clock = quarterClock(value);
  if (!clock) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (!match) return null;
  const at = new Date();
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
  return at.toISOString();
}

function nowTimeToIso(value: string, existingIso: string | null): string | null {
  const clock = quarterClock(value);
  if (!clock) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (!match) return null;
  const at = existingIso ? new Date(existingIso) : new Date();
  if (Number.isNaN(at.getTime())) return null;
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (!existingIso && at.getTime() > Date.now()) at.setDate(at.getDate() - 1);
  return at.toISOString();
}

function selectedInterrupt(root: ParentNode, action: string): Interruptibility | null {
  const pressed = root.querySelector<HTMLElement>(`[data-action="${action}"][aria-pressed="true"]`);
  const value = pressed?.dataset.value;
  if (value === "available" || value === "busy" || value === "dnd") return value;
  return null;
}

function latestPerson(person: Person): Person {
  return state?.people.find((item) => item.id === person.id) ?? person;
}

function writeNow(person: Person, raw: string, interruptibility: Interruptibility | null, timeField: HTMLInputElement | null = null): void {
  const latest = latestPerson(person);
  const message = raw.replace(/\s+/g, " ").trim().slice(0, 140);
  const interrupt = interruptibility ?? latest.interruptibility;
  if (timeField) snapTimeField(timeField);
  const snapped = timeField ? quarterClock(timeField.value) : null;
  const timeChanged = Boolean(timeField && snapped && snapped !== (timeField.dataset.saved ?? ""));
  if (!timeChanged && message === latest.message && interrupt === latest.interruptibility) return;
  const statusSetAt = timeChanged && snapped ? nowTimeToIso(snapped, latest.statusSetAt) : null;
  if (timeField && snapped) timeField.dataset.saved = snapped;
  const presets = asleepPreset(latest, message.toLowerCase() === "asleep");
  savePatch(
    latest.id,
    {
      message,
      interruptibility: interrupt,
      followCalendar: false,
      ...(statusSetAt ? { statusSetAt } : {}),
      ...(presets ? { presets } : {}),
    },
    {
      message,
      interruptibility: interrupt,
      followCalendar: false,
      ...(statusSetAt ? { statusSetAt } : {}),
      ...(presets ? { presets } : {}),
    },
    false,
  );
}

function writeNext(person: Person, rawMessage: string, time: string, interruptibility: Interruptibility, closing: boolean): void {
  const latest = latestPerson(person);
  const trimmed = rawMessage.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!trimmed) {
    if (latest.nextMessage) {
      savePatch(latest.id, { nextMessage: null }, { nextMessage: null, nextInterruptibility: null, nextAt: null }, false);
    }
    return;
  }
  const nextAt = timeInputToIso(time);
  if (!nextAt) {
    if (closing) showBanner("Choose a time for Next.");
    return;
  }
  const sameTime = Boolean(latest.nextAt) && quarterClock(nextTimeValue(latest.nextAt)) === quarterClock(time);
  if (trimmed === (latest.nextMessage ?? "") && interruptibility === latest.nextInterruptibility && sameTime) return;
  const presets = asleepPreset(latestPerson(latest), trimmed.toLowerCase() === "asleep");
  savePatch(
    latest.id,
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, ...(presets ? { presets } : {}) },
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, ...(presets ? { presets } : {}) },
    false,
  );
}

function persistPanel(person: Person, root: HTMLElement, closing: boolean): void {
  const nowRoot = root.querySelector<HTMLElement>('.status-col[data-side="now"]') ?? root;
  const messageInput = nowRoot.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-field="message"]');
  const nowTime = nowRoot.querySelector<HTMLInputElement>('[data-field="now-time"]');
  if (messageInput) writeNow(person, messageInput.value, selectedInterrupt(nowRoot, "choose-now-interrupt"), nowTime);
  const nextRoot = root.querySelector<HTMLElement>('.status-col[data-side="next"]');
  const nextMessage = nextRoot?.querySelector<HTMLInputElement>('[data-field="next-message"]');
  if (nextRoot && nextMessage) {
    const nextTime = nextRoot.querySelector<HTMLInputElement>('[data-field="next-time"]');
    if (nextTime) snapTimeField(nextTime);
    const interrupt = selectedInterrupt(nextRoot, "choose-next-interrupt") ?? latestPerson(person).nextInterruptibility ?? person.interruptibility;
    writeNext(person, nextMessage.value, nextTime?.value ?? "", interrupt, closing);
  }
  const nameInput = root.querySelector<HTMLInputElement>('[data-field="name"]');
  if (nameInput) {
    const name = nameInput.value.replace(/\s+/g, " ").trim().slice(0, 40);
    const latest = latestPerson(person);
    if (!name) {
      if (closing && nameInput.value.trim() === "") showBanner("Name can't be empty.");
    } else if (name !== latest.name) {
      savePatch(latest.id, { name }, { name }, false);
    }
  }
  const defaultMessage = root.querySelector<HTMLInputElement>('[data-field="default-message"]');
  if (defaultMessage) {
    const value = defaultMessage.value.replace(/\s+/g, " ").trim().slice(0, 140);
    const latest = latestPerson(person);
    if (value !== latest.defaultMessage) savePatch(latest.id, { defaultMessage: value }, { defaultMessage: value }, false);
  }
  const duration = root.querySelector<HTMLInputElement>('[data-field="default-duration"]');
  if (duration) {
    const raw = duration.value.trim();
    const defaultDurationMinutes = raw === "" ? null : Number(raw);
    const valid =
      defaultDurationMinutes === null ||
      (Number.isInteger(defaultDurationMinutes) && defaultDurationMinutes >= 1 && defaultDurationMinutes <= 10080);
    const latest = latestPerson(person);
    if (valid && defaultDurationMinutes !== (latest.defaultDurationMinutes ?? null)) {
      savePatch(latest.id, { defaultDurationMinutes }, { defaultDurationMinutes }, false);
    } else if (!valid && closing) {
      showBanner("Use a whole number of minutes, or leave it blank.");
    }
  }
}

function persistPopup(person: Person, root: HTMLElement, closing: boolean): void {
  const text = root.querySelector<HTMLInputElement>('[data-field="edit-text"]');
  if (!text) return;
  if (root.dataset.editTarget === "next") {
    const timeInput = root.querySelector<HTMLInputElement>('[data-field="edit-time"]');
    if (timeInput) snapTimeField(timeInput);
    const interrupt = latestPerson(person).nextInterruptibility ?? person.interruptibility;
    writeNext(person, text.value, timeInput?.value ?? "", interrupt, closing);
    return;
  }
  writeNow(person, text.value, null);
}

function persistDialogEdits(closing: boolean): void {
  if (!state || committing) return;
  committing = true;
  try {
    for (const root of Array.from(document.querySelectorAll<HTMLElement>(".panel, .status-edit"))) {
      const personId = root.closest<HTMLElement>("[data-person]")?.dataset.person;
      const person = state.people.find((item) => item.id === personId);
      if (!person) continue;
      if (root.classList.contains("status-edit")) persistPopup(person, root, closing);
      else persistPanel(person, root, closing);
    }
    const editForm = document.querySelector<HTMLFormElement>("form[data-edit-event]");
    if (editForm) commitEventForm(editForm, "live");
  } finally {
    committing = false;
  }
}

function persistPendingCreates(): void {
  if (!state) return;
  for (const input of Array.from(document.querySelectorAll<HTMLInputElement>('[data-field="new-preset-label"]'))) {
    addPresetFromInput(input, false);
  }
  const add = document.querySelector<HTMLFormElement>("form[data-add-event]");
  const title = add?.querySelector<HTMLInputElement>('input[name="title"]')?.value.trim() ?? "";
  if (add && title) commitEventForm(add, "close");
}

function addPresetFromInput(input: HTMLInputElement, renderAfter = true): void {
  if (!state) return;
  const personId = input.closest<HTMLElement>("[data-person]")?.dataset.person;
  const person = state.people.find((item) => item.id === personId);
  if (!person) return;
  if (input.dataset.adding === "1") return;
  const label = input.value.replace(/\s+/g, " ").trim().slice(0, 24);
  if (!label) return;
  input.dataset.adding = "1";
  if (person.presets.length >= 8) {
    showBanner("Remove a preset first — eight is the limit.");
    return;
  }
  const root = input.closest(".panel, .status-edit") ?? input.parentElement;
  const nowRoot = root?.querySelector<HTMLElement>('.status-col[data-side="now"]') ?? root;
  const interruptibility = (nowRoot ? selectedInterrupt(nowRoot, "choose-now-interrupt") : null) ?? person.interruptibility;
  const message = label;
  const presets = [...person.presets, { id: uid(), label, message, interruptibility }];
  input.value = "";
  savePatch(person.id, { presets }, { presets }, renderAfter);
}

function dismissPopup(): void {
  if (!statusEditId) return;
  persistDialogEdits(true);
  flushDebounce();
  statusEditId = null;
  render();
}

function dismissConfig(): void {
  if (!expandedId) return;
  persistDialogEdits(true);
  persistPendingCreates();
  flushDebounce();
  expandedId = null;
  editingPresets = false;
  editingEventId = null;
  render();
}

function closeIfOutside(raw: Element): boolean {
  if (!state) return false;
  if (statusEditId) {
    if (raw.closest(".status-edit")) return false;
    dismissPopup();
    return true;
  }
  if (expandedId) {
    if (raw.closest(".panel")) return false;
    dismissConfig();
    return true;
  }
  return false;
}

function onKeyDown(event: KeyboardEvent): void {
  if (!state) return;
  const target = event.target;
  if (event.key === "Enter" && target instanceof HTMLInputElement && target.dataset.field === "new-preset-label") {
    event.preventDefault();
    addPresetFromInput(target);
    return;
  }
  if (event.key !== "Escape") return;
  if (!statusEditId && !expandedId) return;
  event.preventDefault();
  if (statusEditId) dismissPopup();
  else dismissConfig();
}

function saveChosenStatus(
  person: Person,
  message: string,
  interruptibility: Interruptibility,
  addAsleep: boolean,
  repaired: Preset[] | null = null,
): void {
  const trimmed = message.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!trimmed) {
    showBanner(statusEditTarget === "next" ? "Type a Next status first." : "Type a status first.");
    return;
  }
  if (statusEditTarget === "next") {
    const time = document.querySelector<HTMLInputElement>('.status-edit [data-field="edit-time"]')?.value ?? "";
    saveNextStatus(person, trimmed, interruptibility, time, addAsleep, repaired);
    return;
  }
  const base = repaired ?? person.presets;
  const added = asleepPreset({ ...person, presets: base }, addAsleep);
  const presets = added ?? repaired ?? undefined;
  statusEditId = null;
  savePatch(
    person.id,
    { message: trimmed, interruptibility, followCalendar: false, ...(presets ? { presets } : {}) },
    { message: trimmed, interruptibility, followCalendar: false, ...(presets ? { presets } : {}) },
  );
  showBanner("Saved");
}

function saveNextStatus(
  person: Person,
  message: string,
  interruptibility: Interruptibility,
  time: string,
  addAsleep: boolean,
  repaired: Preset[] | null = null,
): void {
  const trimmed = message.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!trimmed) {
    showBanner("Type a Next status first.");
    return;
  }
  const nextAt = timeInputToIso(time);
  if (!nextAt) {
    showBanner("Choose a time for Next.");
    return;
  }
  const base = repaired ?? person.presets;
  const added = asleepPreset({ ...person, presets: base }, addAsleep);
  const presets = added ?? repaired ?? undefined;
  statusEditId = null;
  savePatch(
    person.id,
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, ...(presets ? { presets } : {}) },
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, ...(presets ? { presets } : {}) },
  );
  showBanner("Saved");
}

function choiceFromChip(
  person: Person,
  target: HTMLElement,
): { message: string; interruptibility: Interruptibility; presets: Preset[] | null } | null {
  const preset = target.dataset.preset ? shownPresets(person).find((item) => item.id === target.dataset.preset) : undefined;
  const interruptibility = preset?.interruptibility ?? target.dataset.interrupt;
  if (interruptibility !== "available" && interruptibility !== "busy" && interruptibility !== "dnd") return null;
  const message = (preset?.message ?? target.dataset.message ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!message) return null;
  const presets = shownPresets(person);
  const changed = presets.some((item, index) => item.message !== person.presets[index]?.message);
  return { message, interruptibility, presets: changed ? presets : null };
}

function asleepPreset(person: Person, addAsleep: boolean): Person["presets"] | null {
  if (!addAsleep || hasAsleep(person) || person.presets.length >= 8) return null;
  return [...person.presets, { id: uid(), ...ASLEEP }];
}

function othersStatusPanel(person: Person, now: Date): string {
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(person.name)}" style="--accent:${safeColor(person.background.color)};--accent-ink:${prefersDarkInk(person.background.color) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="day-title">${esc(person.name)}</p>
      ${closeButton("collapse")}
    </div>
    <label class="field">Status
      <textarea data-field="message" rows="2" maxlength="140">${esc(person.message)}</textarea>
    </label>
    <div class="picks" role="radiogroup" aria-label="Interruptibility">
      ${INTERRUPT_ORDER.map((key) => {
        const selected = person.interruptibility === key;
        return `<button class="pick" type="button" data-action="pick-interrupt" data-value="${key}" role="radio" aria-checked="${selected ? "true" : "false"}">${icon(key)}<span>${esc(INTERRUPT[key].label)}</span></button>`;
      }).join("")}
    </div>
    <div class="chips">
      ${person.presets
        .map(
          (preset) =>
            `<button class="chip" type="button" data-action="apply-preset" data-preset="${esc(preset.id)}">${esc(preset.label)}</button>`,
        )
        .join("")}
    </div>
    <p class="hint">${esc(person.name)} allows other people to set this status.</p>
    ${agendaHtml(person, now, effectiveHour12(), true)}
    ${overrideBackgroundHtml(person)}
  </div>`;
}

function readOnlyPanel(person: Person, now: Date): string {
  const display = displayedStatus(person, now);
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(display.message || "Status")}">
    <div class="dialog-bar"><p class="day-title">${esc(display.message || "No status")}</p>${closeButton("collapse")}</div>
    <p class="meta">${esc(INTERRUPT[display.interruptibility].label)}</p>
    ${agendaHtml(person, now, effectiveHour12(), true)}
    <p class="hint">${esc(person.name)} doesn't allow other people to set their status.</p>
    ${overrideBackgroundHtml(person)}
  </div>`;
}

function overrideBackgroundHtml(person: Person): string {
  const background = shownBackground(person);
  const viewer = state?.people.find((item) => item.id === session.personId);
  return `<h3 class="section-label">On your board</h3>
    <p class="hint">Only you see this. ${esc(person.name)}'s own background stays what they chose.</p>
    ${backgroundControls(background, "override", { google: Boolean(viewer?.hasPhotos), picking: pickerOverrideFor === person.id })}
    ${viewerBackgrounds[person.id] ? `<button class="linkish" type="button" data-action="override-clear">Use their background</button>` : ""}`;
}

function backgroundControls(
  background: Background,
  mode: "shared" | "override",
  options: { google: boolean; picking: boolean },
): string {
  const swatchAction = mode === "shared" ? "swatch" : "override-swatch";
  const colorField = mode === "shared" ? "color" : "override-color";
  const photoField = mode === "shared" ? "photo" : "override-photo";
  const removeAction = mode === "shared" ? "remove-photo" : "override-remove-photo";
  const pickAction = mode === "shared" ? "pick-photo" : "override-pick-photo";
  return `<div class="swatches">
      ${SWATCHES.map((color) => {
        const on = !background.image && background.color.toLowerCase() === color;
        return `<button class="swatch" type="button" data-action="${swatchAction}" data-color="${color}" style="background:${color}" aria-label="${color}" aria-pressed="${on ? "true" : "false"}"></button>`;
      }).join("")}
      <label class="swatch" style="background:${esc(background.color)}" aria-label="Custom color">
        <input data-field="${colorField}" type="color" value="${esc(safeColor(background.color))}" aria-label="Custom color">
      </label>
    </div>
    <div class="row" style="margin-top:8px">
      <label class="btn ghost file">Use a photo<input data-field="${photoField}" type="file" accept="image/*" hidden></label>
      ${options.google ? `<button class="btn ghost" type="button" data-action="${pickAction}">Google Photos</button>` : ""}
      ${options.picking ? `<button class="linkish" type="button" data-action="cancel-photo">Cancel pick</button>` : ""}
      ${background.image ? `<button class="linkish" type="button" data-action="${removeAction}">Remove photo</button>` : ""}
    </div>`;
}

function presetsHtml(person: Person): string {
  if (editingPresets) {
    return `<div class="row-head"><h3>Presets</h3><button class="text-btn" type="button" data-action="done-presets">Done</button></div>
      <button class="btn ghost" type="button" data-action="save-preset">Add this status</button>
      ${person.presets
        .map(
          (preset) => `<div class="preset-card">
            <label class="field">Label <input data-field="preset-label" data-preset="${esc(preset.id)}" type="text" maxlength="24" value="${esc(preset.label)}"></label>
            <label class="field">Message <input data-field="preset-message" data-preset="${esc(preset.id)}" type="text" maxlength="140" value="${esc(preset.message)}"></label>
            <div class="mini-picks">
              ${INTERRUPT_ORDER.map(
                (key) =>
                  `<button type="button" data-action="preset-interrupt" data-preset="${esc(preset.id)}" data-value="${key}" aria-pressed="${preset.interruptibility === key ? "true" : "false"}">${esc(INTERRUPT[key].short)}</button>`,
              ).join("")}
            </div>
            <button class="linkish" type="button" data-action="remove-preset" data-preset="${esc(preset.id)}">Remove</button>
          </div>`,
        )
        .join("")}`;
  }
  return `<div class="row-head"><h3>Presets</h3><button class="text-btn" type="button" data-action="edit-presets">Edit</button></div>
    <div class="chips">
      ${person.presets
        .map((preset) => {
          const active = preset.id === selectedPresetId(shownPresets(person), { message: person.message, interruptibility: person.interruptibility });
          return `<button class="chip${active ? " active" : ""}" type="button" data-action="apply-preset" data-preset="${esc(preset.id)}">${esc(preset.label)}</button>`;
        })
        .join("")}
      <button class="chip" type="button" data-action="save-preset">Add this status</button>
    </div>`;
}

function agendaHtml(person: Person, now: Date, hour12: boolean, readOnly = false): string {
  const items = buildAgenda(person.events, now);
  const notes = [
    person.events.some((event) => event.source === "example") ? "Example blocks are sample data, not a calendar." : "",
    person.hasCalendar && person.events.some((event) => event.source === "google")
      ? "Calendar blocks are from this person's Google account. They load when you open the page or tap Refresh."
      : person.events.some((event) => event.source === "google")
        ? "Calendar blocks came from the link saved on the server."
        : "",
  ].filter(Boolean);
  if (items.length === 0) return `<p class="empty">Nothing on the day yet. Add a block, or connect a calendar.</p>`;
  return `${notes.map((note) => `<p class="note">${esc(note)}</p>`).join("")}
    <ol class="agenda">
      ${items
        .map((item) => {
          if (item.kind === "open") return openRow(item.startMin, item.endMin, item.now, hour12);
          if (item.kind === "allday") return eventRow(item.event, true, hour12, readOnly);
          return eventRow(item.event, item.now, hour12, readOnly);
        })
        .join("")}
    </ol>
    ${
      !readOnly && person.events.some((event) => event.source === "example")
        ? `<button class="linkish" type="button" data-action="clear-examples">Clear example blocks</button>`
        : ""
    }`;
}

function openRow(startMin: number, endMin: number, now: boolean, hour12: boolean): string {
  return `<li class="slot open">
    <div class="slot-top"><span class="when">${esc(formatMinutes(startMin, hour12))} – ${esc(formatMinutes(endMin, hour12))}</span>${now ? `<span class="pill now">Now</span>` : ""}</div>
    <p class="what">${now ? "Open now" : "Open"}</p>
  </li>`;
}

function eventRow(
  event: { id: string; title: string; source: DayEvent["source"]; interruptibility: Interruptibility | null; allDay: boolean; startMin: number; endMin: number },
  now: boolean,
  hour12: boolean,
  readOnly = false,
): string {
  if (editingEventId === event.id && event.source !== "google") {
    return `<li class="slot"><form class="stack" data-edit-event="${esc(event.id)}">
      <input name="title" type="text" maxlength="80" value="${esc(event.title)}" required>
      ${
        event.allDay
          ? ""
          : `<div class="times"><input name="start" type="time" value="${minutesToHm(event.startMin)}" required><input name="end" type="time" value="${minutesToHm(event.endMin)}" required></div>`
      }
      <select name="interrupt">${interruptOptions(event.interruptibility)}</select>
    </form></li>`;
  }
  const when = event.allDay
    ? "All day"
    : `${formatMinutes(event.startMin, hour12)} – ${formatMinutes(event.endMin, hour12)}`;
  return `<li class="slot">
    <div class="slot-top">
      <span class="when">${esc(when)}</span>
      <span class="pills">
        ${now ? `<span class="pill now">Now</span>` : ""}
        ${event.source === "example" ? `<span class="pill example">Example</span>` : ""}
        ${event.source === "google" ? `<span class="pill calendar">Calendar</span>` : ""}
      </span>
    </div>
    <p class="what">${esc(event.title)}</p>
    ${event.interruptibility ? `<p class="meta">${esc(INTERRUPT[event.interruptibility].label)}</p>` : ""}
    ${
      readOnly
        ? ""
        : `<div class="slot-actions">
      <button class="linkish" type="button" data-action="use-event" data-event="${esc(event.id)}">Use as status</button>
      ${
        event.source === "google"
          ? ""
          : `<button class="linkish" type="button" data-action="edit-event" data-event="${esc(event.id)}">Edit</button>
             <button class="linkish" type="button" data-action="delete-event" data-event="${esc(event.id)}">Delete</button>`
      }
    </div>`
    }
  </li>`;
}

function addForm(now: Date): string {
  const startHour = Math.min(22, now.getHours() + 1);
  const start = `${String(startHour).padStart(2, "0")}:00`;
  const end = `${String(Math.min(23, startHour + 1)).padStart(2, "0")}:00`;
  return `<form class="add-form" data-add-event>
    <h3 class="section-label">Add a block</h3>
    <input name="title" type="text" maxlength="80" placeholder="What's happening" autocomplete="off">
    <div class="times"><input name="start" type="time" value="${start}" required><input name="end" type="time" value="${end}" required></div>
    <select name="interrupt">${interruptOptions(null)}</select>
    <button class="btn" type="submit">Add to today</button>
  </form>`;
}

function interruptOptions(selected: Interruptibility | null): string {
  const options: Array<[string, string]> = [
    ["", "No interrupt icon"],
    ["available", "Available"],
    ["busy", "Busy"],
    ["dnd", "Do not disturb"],
  ];
  return options
    .map(([value, label]) => `<option value="${value}"${selected === value || (selected === null && value === "") ? " selected" : ""}>${label}</option>`)
    .join("");
}

function calendarHtml(person: Person, hour12: boolean): string {
  const loaded = person.calendarLoadedAt ? ` Last loaded ${formatStamp(person.calendarLoadedAt, hour12)}.` : "";
  const google = person.hasCalendar
    ? `<p class="note">Signed in as ${esc(person.googleEmail || "this Google account")}. Calendar items load when you open the page or tap Refresh. They can show on the bar while an event is happening. Example blocks stay samples.</p>
       <button class="btn" type="button" data-action="refresh-calendar">Refresh calendar</button>`
    : session.oauthConfigured
      ? `<p class="note">Sign in with Google for this person to load their calendar.</p>`
      : "";
  return `<div class="stack">
    ${google}
    <p class="note">Without Google sign-in, you can paste a secret iCal address. It is stored on the server, not in the app source.</p>
    ${person.calendarConnected ? `<p class="note">A link is saved.${esc(loaded)}</p>` : ""}
    ${person.calendarError ? `<p class="warn">${esc(person.calendarError)}</p>` : ""}
    <label class="check"><input data-field="follow" type="checkbox" ${person.followCalendar ? "checked" : ""}> <span>While a loaded calendar event is happening, show it on the bar. Example blocks never do this.</span></label>
    <input name="calendarUrl" type="url" inputmode="url" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="https://calendar.google.com/calendar/ical/…">
    <div class="row">
      <button class="btn" type="button" data-action="save-calendar">Load calendar</button>
      ${person.calendarConnected ? `<button class="btn ghost" type="button" data-action="refresh-calendar">Refresh</button>` : ""}
    </div>
    ${person.calendarConnected ? `<button class="linkish" type="button" data-action="disconnect-calendar">Remove link</button>` : ""}
  </div>`;
}

function onClick(event: MouseEvent): void {
  const raw = event.target instanceof Element ? event.target : null;
  const target = raw?.closest<HTMLElement>("[data-action]") ?? null;
  if (suppressClick) {
    suppressClick = false;
    const action = target?.dataset.action;
    if (action !== "apply-preset" && action !== "close-status-edit" && action !== "use-status-choice" && action !== "save-status-edit") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
  if (raw && closeIfOutside(raw)) return;
  if (!target || !state) return;
  const action = target.dataset.action;
  const personId = target.closest<HTMLElement>("[data-person]")?.dataset.person;
  if (action === "retry") {
    loadError = null;
    render();
    void boot();
    return;
  }
  if (action === "edit-order") {
    cancelHold();
    statusEditId = null;
    editingOrder = !editingOrder;
    if (editingOrder) {
      expandedId = null;
      editingPresets = false;
      editingEventId = null;
    }
    render();
    return;
  }
  if (editingOrder && (action === "toggle" || action === "cycle" || action === "collapse")) return;
  if (action === "refresh-board") {
    void refreshFromServer();
    return;
  }
  if (action === "sign-out") {
    void api("/api/auth/logout", { method: "POST" }).then(() => boot());
    return;
  }
  if (action === "dev-sign-in") {
    const choice = target.dataset.personChoice;
    void api("/api/auth/dev", { method: "POST", body: JSON.stringify({ personId: choice }) }).then(() => boot());
    return;
  }
  if (action === "pick-photo" && personId) {
    pickerOverrideFor = null;
    void startPhotoPick(personId);
    return;
  }
  if (action === "override-pick-photo" && personId && session.personId) {
    pickerOverrideFor = personId;
    void startPhotoPick(session.personId);
    return;
  }
  if (action === "cancel-photo") {
    const id = pickerPersonId;
    pickerOverrideFor = null;
    stopPhotoPick(id ?? undefined);
    render();
    return;
  }
  if (action === "disconnect-google" && personId) {
    void api<Household>(`/api/people/${personId}/google`, { method: "DELETE" }).then((next) => {
      adoptServerHousehold(next, true);
    });
    return;
  }
  if (!personId && action !== "retry") return;
  const person = state.people.find((item) => item.id === personId);
  if (!person && action !== "retry") return;
  if (!person) return;

  if (action === "toggle") {
    if (expandedId === person.id) {
      dismissConfig();
      return;
    }
    if (expandedId || statusEditId) {
      persistDialogEdits(true);
      persistPendingCreates();
      flushDebounce();
    }
    statusEditId = null;
    expandedId = person.id;
    editingPresets = false;
    editingEventId = null;
    render();
    return;
  }
  if (action === "collapse") {
    dismissConfig();
    return;
  }
  if (action === "close-status-edit") {
    dismissPopup();
    return;
  }
  if (action === "choose-edit-interrupt" || action === "choose-next-interrupt" || action === "choose-now-interrupt") {
    const group = target.closest(".picks");
    group?.querySelectorAll<HTMLElement>(`[data-action="${action}"]`).forEach((button) => {
      const on = button === target;
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.setAttribute("aria-checked", on ? "true" : "false");
    });
    persistDialogEdits(false);
    return;
  }
  if (action === "apply-next-preset") {
    const choice = choiceFromChip(person, target);
    if (!choice) return;
    const time = target.closest(".status-col")?.querySelector<HTMLInputElement>('[data-field="next-time"]')?.value ?? nextTimeValue(person.nextAt);
    saveNextStatus(person, choice.message, choice.interruptibility, time, target.dataset.builtin === "asleep", choice.presets);
    return;
  }
  if (action === "start-add-preset") {
    const box = target.closest(".panel, .status-edit")?.querySelector<HTMLElement>(".new-preset");
    if (box) box.hidden = false;
    box?.querySelector("input")?.focus();
    return;
  }
  if (action === "create-preset") {
    const input = target.closest(".panel, .status-edit")?.querySelector<HTMLInputElement>('[data-field="new-preset-label"]');
    if (!input || !input.value.trim()) {
      showBanner("Name the preset.");
      return;
    }
    addPresetFromInput(input);
    return;
  }
  if (action === "use-status-choice") {
    const choice = choiceFromChip(person, target);
    if (!choice) return;
    saveChosenStatus(person, choice.message, choice.interruptibility, target.dataset.builtin === "asleep", choice.presets);
    return;
  }
  if (action === "clear-next") {
    statusEditId = null;
    savePatch(person.id, { nextMessage: null }, { nextMessage: null, nextInterruptibility: null, nextAt: null });
    showBanner("Saved");
    return;
  }
  if (action === "add-asleep") {
    if (person.presets.length >= 8) {
      showBanner("Remove a preset first — eight is the limit.");
      return;
    }
    const presets = [...person.presets, { id: uid(), ...ASLEEP }];
    savePatch(person.id, { presets }, { presets });
    showBanner("Asleep added");
    return;
  }
  if (action === "cycle") {
    if (!canSetStatus(person)) return;
    const display = displayedStatus(person, new Date());
    const next = INTERRUPT_ORDER[(INTERRUPT_ORDER.indexOf(display.interruptibility) + 1) % INTERRUPT_ORDER.length] ?? "available";
    if (display.fromCalendar) showBanner("Showing the icon you picked. Calendar follow is off.");
    savePatch(person.id, { interruptibility: next, followCalendar: false }, { interruptibility: next, followCalendar: false });
    return;
  }
  if (action === "default-interrupt") {
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    savePatch(person.id, { defaultInterruptibility: value }, { defaultInterruptibility: value });
    return;
  }
  if (action === "pick-interrupt") {
    if (!canSetStatus(person)) return;
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    savePatch(person.id, { interruptibility: value, followCalendar: false }, { interruptibility: value, followCalendar: false });
    return;
  }
  if (action === "apply-preset") {
    if (!canSetStatus(person)) return;
    const choice = choiceFromChip(person, target);
    if (!choice) return;
    statusEditId = null;
    const added = asleepPreset({ ...person, presets: choice.presets ?? person.presets }, target.dataset.builtin === "asleep");
    const presets = added ?? choice.presets ?? undefined;
    savePatch(
      person.id,
      { message: choice.message, interruptibility: choice.interruptibility, followCalendar: false, ...(presets ? { presets } : {}) },
      { message: choice.message, interruptibility: choice.interruptibility, followCalendar: false, ...(presets ? { presets } : {}) },
    );
    return;
  }
  if (action === "edit-presets") {
    editingPresets = true;
    render();
    return;
  }
  if (action === "done-presets") {
    flushDebounce();
    editingPresets = false;
    render();
    return;
  }
  if (action === "save-preset") {
    if (person.presets.length >= 8) {
      showBanner("Remove a preset first — eight is the limit.");
      return;
    }
    const created: Preset = {
      id: uid(),
      label: (person.message || "Preset").slice(0, 24),
      message: person.message,
      interruptibility: person.interruptibility,
    };
    const presets = [...person.presets, created];
    editingPresets = true;
    savePatch(person.id, { presets }, { presets });
    return;
  }
  if (action === "remove-preset") {
    const presets = person.presets.filter((item) => item.id !== target.dataset.preset);
    savePatch(person.id, { presets }, { presets });
    return;
  }
  if (action === "preset-interrupt") {
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    const interruptibility: Interruptibility = value;
    const presets = person.presets.map((item) =>
      item.id === target.dataset.preset ? { ...item, interruptibility } : item,
    );
    savePatch(person.id, { presets }, { presets });
    return;
  }
  if (action === "override-swatch") {
    const color = target.dataset.color;
    if (!color) return;
    setOverride(person.id, { color, image: null, gradient: null });
    return;
  }
  if (action === "override-remove-photo") {
    const background = shownBackground(person);
    setOverride(person.id, { color: background.color, image: null, gradient: background.gradient });
    return;
  }
  if (action === "override-clear") {
    setOverride(person.id, null);
    return;
  }
  if (action === "swatch") {
    const color = target.dataset.color;
    if (!color) return;
    const background = { color, image: null, gradient: null };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "remove-photo") {
    const background = { color: person.background.color, image: null, gradient: person.background.gradient };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "clear-examples") {
    const events = nonGoogle(person).filter((item) => item.source !== "example");
    savePatch(person.id, { events, examplesCleared: true }, { events: mergeGoogle(person, events), examplesCleared: true });
    return;
  }
  if (action === "delete-event") {
    const events = nonGoogle(person).filter((item) => item.id !== target.dataset.event);
    savePatch(person.id, { events }, { events: mergeGoogle(person, events) });
    return;
  }
  if (action === "edit-event") {
    editingEventId = target.dataset.event ?? null;
    render();
    return;
  }
  if (action === "use-event") {
    const block = person.events.find((item) => item.id === target.dataset.event);
    if (!block) return;
    const interruptibility = block.interruptibility ?? (block.source === "google" ? "busy" : person.interruptibility);
    savePatch(
      person.id,
      { message: block.title.slice(0, 140), interruptibility, followCalendar: false },
      { message: block.title.slice(0, 140), interruptibility, followCalendar: false },
    );
    return;
  }
  if (action === "save-calendar") void saveCalendar(person.id);
  if (action === "refresh-calendar") void refreshCalendar(person.id);
  if (action === "disconnect-calendar") void disconnectCalendar(person.id);
}

function onInput(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) || !state) return;
  const personId = target.closest<HTMLElement>("[data-person]")?.dataset.person;
  if (!personId) return;
  const field = target.dataset.field;
  if (field === "default-message" && target instanceof HTMLInputElement) {
    patchLocal(personId, { defaultMessage: target.value.slice(0, 140) });
    debounce(`default:${personId}`, 400, () => {
      const defaultMessage = state?.people.find((person) => person.id === personId)?.defaultMessage ?? "";
      savePatch(personId, { defaultMessage }, undefined, false);
    });
  }
  if (
    field === "message" ||
    field === "next-message" ||
    field === "next-time" ||
    field === "now-time" ||
    field === "edit-text" ||
    field === "edit-time" ||
    target.closest("form[data-edit-event]")
  ) {
    debounce(`live:${personId}`, 350, () => persistDialogEdits(false));
    return;
  }
  if (field === "preset-label" || field === "preset-message") {
    const presetId = target.dataset.preset;
    const person = state.people.find((item) => item.id === personId);
    if (!person || !presetId) return;
    const presets = person.presets.map((preset) => {
      if (preset.id !== presetId) return preset;
      return field === "preset-label"
        ? { ...preset, label: target.value.slice(0, 24) }
        : { ...preset, message: target.value.slice(0, 140) };
    });
    patchLocal(personId, { presets });
    debounce(`presets:${personId}`, 400, () => {
      const latest = state?.people.find((item) => item.id === personId)?.presets;
      if (latest) savePatch(personId, { presets: latest }, undefined, false);
    });
  }
  if (field === "color" && target instanceof HTMLInputElement) {
    const color = target.value;
    const background = { color, image: null, gradient: null };
    patchLocal(personId, { background });
    const bar = target.closest<HTMLElement>(".bar");
    if (bar) {
      bar.style.backgroundColor = color;
      bar.style.backgroundImage = "none";
      bar.dataset.ink = prefersDarkInk(color) ? "dark" : "light";
    }
    debounce(`color:${personId}`, 250, () => {
      savePatch(personId, { background }, undefined, false);
    });
  }
  if ((field === "override-color" || field === "override-gradient-from" || field === "override-gradient-to") && target instanceof HTMLInputElement) {
    const root = target.closest(".panel");
    const current = state.people.find((person) => person.id === personId);
    if (!current) return;
    const shown = shownBackground(current);
    let background: Background;
    if (field === "override-color") {
      background = { color: target.value, image: null, gradient: null };
    } else {
      const from = root?.querySelector<HTMLInputElement>('[data-field="override-gradient-from"]')?.value ?? shown.gradient?.from ?? shown.color;
      const to = root?.querySelector<HTMLInputElement>('[data-field="override-gradient-to"]')?.value ?? shown.gradient?.to ?? "#e7c7ca";
      background = { color: from, image: null, gradient: { from, to } };
    }
    viewerBackgrounds = { ...viewerBackgrounds, [personId]: background };
    const bar = target.closest<HTMLElement>(".bar");
    if (bar) {
      const painted = { ...current, background };
      bar.dataset.ink = barInk(painted);
      const style = barStyle(painted);
      const colorMatch = /background-color:([^;]+)/.exec(style);
      const imageMatch = /background-image:([^;]+)/.exec(style);
      if (colorMatch?.[1]) bar.style.backgroundColor = colorMatch[1];
      bar.style.backgroundImage = imageMatch?.[1] ?? "none";
    }
    debounce(`override:${personId}`, 250, () => {
      const latest = viewerBackgrounds[personId];
      if (latest) setOverride(personId, latest, false);
    });
    return;
  }
  if ((field === "gradient-from" || field === "gradient-to") && target instanceof HTMLInputElement) {
    const root = target.closest(".panel");
    const from = root?.querySelector<HTMLInputElement>('[data-field="gradient-from"]')?.value ?? target.value;
    const to = root?.querySelector<HTMLInputElement>('[data-field="gradient-to"]')?.value ?? target.value;
    const background = { color: from, image: null, gradient: { from, to } };
    patchLocal(personId, { background });
    const bar = target.closest<HTMLElement>(".bar");
    if (bar) {
      bar.style.backgroundImage = `linear-gradient(160deg, ${from}, ${to})`;
      bar.dataset.ink = barInk({ ...state!.people.find((person) => person.id === personId)!, background });
    }
    debounce(`gradient:${personId}`, 250, () => {
      savePatch(personId, { background }, undefined, false);
    });
  }
}

function onChange(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.closest("form[data-edit-event]")) {
    persistDialogEdits(false);
    return;
  }
  if (!(target instanceof HTMLInputElement) || !state) return;
  if (target.dataset.field === "new-preset-label") {
    addPresetFromInput(target);
    return;
  }
  if (target.dataset.field === "next-time" || target.dataset.field === "now-time" || target.dataset.field === "edit-time") {
    snapTimeField(target);
    persistDialogEdits(false);
    return;
  }
  const personId = target.closest<HTMLElement>("[data-person]")?.dataset.person;
  if (target.dataset.device === "vibrate") {
    savePrefs({ vibrate: target.checked });
    return;
  }
  if (target.dataset.device === "hour24") {
    savePrefs({ hour12: !target.checked });
    return;
  }
  if (!personId) return;
  if (target.dataset.field === "name") {
    const name = target.value.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!name) {
      showBanner("Name can't be empty.");
      render();
      return;
    }
    savePatch(personId, { name }, { name }, false);
    return;
  }
  if (target.dataset.field === "default-duration" && target instanceof HTMLInputElement) {
    const raw = target.value.trim();
    const defaultDurationMinutes = raw === "" ? null : Number(raw);
    if (defaultDurationMinutes !== null && (!Number.isInteger(defaultDurationMinutes) || defaultDurationMinutes < 1 || defaultDurationMinutes > 10080)) {
      showBanner("Use a whole number of minutes, or leave it blank.");
      return;
    }
    savePatch(personId, { defaultDurationMinutes }, { defaultDurationMinutes });
    return;
  }
  if (target.dataset.field === "allow-others") {
    savePatch(personId, { allowOthersToSetStatus: target.checked }, { allowOthersToSetStatus: target.checked });
    return;
  }
  if (target.dataset.field === "show-next") {
    savePatch(personId, { showNext: target.checked }, { showNext: target.checked });
    return;
  }
  if (target.dataset.field === "follow") {
    savePatch(personId, { followCalendar: target.checked }, { followCalendar: target.checked });
    return;
  }
  if ((target.dataset.field === "photo" || target.dataset.field === "override-photo") && target.files?.[0]) {
    const file = target.files[0];
    const override = target.dataset.field === "override-photo";
    void compressImage(file)
      .then((image) => {
        const person = state?.people.find((item) => item.id === personId);
        const color = (override && person ? shownBackground(person).color : person?.background.color) ?? "#3ea2b1";
        const background = { color, image, gradient: null };
        if (override) setOverride(personId, background);
        else savePatch(personId, { background }, { background });
      })
      .catch((error: unknown) => {
        showBanner(error instanceof Error ? error.message : "Could not use that photo.");
      });
  }
}

function onSubmit(event: SubmitEvent): void {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  commitEventForm(form, "submit");
}

function commitEventForm(form: HTMLFormElement, mode: "submit" | "live" | "close"): void {
  if (!state) return;
  const personId = form.closest<HTMLElement>("[data-person]")?.dataset.person;
  const person = state.people.find((item) => item.id === personId);
  if (!person) return;
  const data = new FormData(form);
  const title = String(data.get("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!title) return;
  const interruptRaw = String(data.get("interrupt") || "");
  const interruptibility = interruptRaw === "available" || interruptRaw === "busy" || interruptRaw === "dnd" ? interruptRaw : null;
  const existingId = form.dataset.editEvent;
  const existing = existingId ? person.events.find((item) => item.id === existingId) : undefined;
  let events = nonGoogle(person);
  if (existing?.allDay) {
    if (existing.title === title && (existing.interruptibility ?? null) === interruptibility) return;
    events = events.map((item) => (item.id === existing.id ? { ...item, title, interruptibility } : item));
  } else {
    const start = String(data.get("start") || "");
    const end = String(data.get("end") || "");
    const timesOk = /^([01]\d|2[0-3]):[0-5]\d$/.test(start) && /^([01]\d|2[0-3]):[0-5]\d$/.test(end) && end > start;
    if (!timesOk) {
      if (mode !== "live") showBanner("Add a title and an end time after the start.");
      return;
    }
    if (existing) {
      if (
        existing.title === title &&
        existing.startTime === start &&
        existing.endTime === end &&
        (existing.interruptibility ?? null) === interruptibility
      ) {
        return;
      }
      events = events.map((item) =>
        item.id === existing.id
          ? { ...item, title, startTime: start, endTime: end, interruptibility, source: "manual" as const, date: localYmd(new Date()), allDay: false }
          : item,
      );
    } else if (mode === "live") {
      return;
    } else {
      events = [
        ...events,
        {
          id: uid(),
          title,
          allDay: false,
          interruptibility,
          source: "manual" as const,
          date: localYmd(new Date()),
          endDate: null,
          startTime: start,
          endTime: end,
          start: null,
          end: null,
        },
      ];
    }
  }
  if (mode === "submit" && existingId) editingEventId = null;
  savePatch(person.id, { events }, { events: mergeGoogle(person, events) }, mode === "submit");
}

async function saveCalendar(personId: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>('input[name="calendarUrl"]');
  const url = input?.value.trim() ?? "";
  if (!url) {
    showBanner("Paste a Google Calendar secret iCal address first.");
    return;
  }
  try {
    const next = await api<Household>(`/api/people/${personId}/calendar`, { method: "PUT", body: JSON.stringify({ url }) });
    adoptServerHousehold(next, false);
    pending = null;
    noteSnapshot(next, true);
    const person = next.people.find((item) => item.id === personId);
    banner = person?.calendarError || "Calendar loaded for today and the next couple of days.";
    render();
    window.setTimeout(() => {
      if (banner) {
        banner = null;
        document.querySelector(".toast")?.remove();
      }
    }, 3600);
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "Could not load that calendar.");
  }
}

async function refreshCalendar(personId: string): Promise<void> {
  try {
    const next = await api<Household>(`/api/people/${personId}/calendar/refresh`, { method: "POST" });
    adoptServerHousehold(next, false);
    pending = null;
    noteSnapshot(next, true);
    const person = next.people.find((item) => item.id === personId);
    banner = person?.calendarError || "Calendar refreshed.";
    render();
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "Could not refresh the calendar.");
  }
}

async function disconnectCalendar(personId: string): Promise<void> {
  try {
    const next = await api<Household>(`/api/people/${personId}/calendar`, { method: "DELETE" });
    adoptServerHousehold(next, false);
    pending = null;
    noteSnapshot(next, true);
    render();
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "Could not remove the calendar link.");
  }
}

const persistedRepairs = new Set<string>();

function adoptServerHousehold(next: Household, renderAfter: boolean): void {
  const dirty: Array<{ id: string; presets: Preset[] }> = [];
  const people = next.people.map((person) => {
    const presets = repairCopiedPresets(person.presets);
    if (presets === person.presets) return person;
    dirty.push({ id: person.id, presets });
    return { ...person, presets };
  });
  state = dirty.length ? { ...next, people } : next;
  if (renderAfter) render();
  if (editingPresets) return;
  for (const item of dirty) {
    const key = `${item.id}:${item.presets.map((preset) => `${preset.id}:${preset.message}`).join("|")}`;
    if (persistedRepairs.has(key)) continue;
    persistedRepairs.add(key);
    savePatch(item.id, { presets: item.presets }, undefined, false);
  }
}

function savePatch(id: string, patch: Record<string, unknown>, optimistic?: Partial<Person>, renderAfter = true): void {
  if (optimistic) patchLocal(id, optimistic);
  if (renderAfter) render();
  const seq = ++saveSeq;
  saves += 1;
  queue = queue
    .then(async () => {
      const next = await api<Household>(`/api/people/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      if (seq !== saveSeq) return;
      pending = null;
      offline = false;
      noteSnapshot(next, true);
      adoptServerHousehold(next, renderAfter && !shouldDeferRender());
    })
    .catch((error: unknown) => {
      if (seq !== saveSeq) return;
      banner = error instanceof Error ? error.message : "Couldn't save that.";
      void reload();
    })
    .finally(() => {
      saves -= 1;
    });
}

async function reload(): Promise<void> {
  try {
    const next = await api<Household>("/api/household");
    adoptServerHousehold(next, false);
    pending = null;
    noteSnapshot(next, true);
    render();
  } catch {
    offline = true;
    render();
  }
}

function patchLocal(id: string, partial: Partial<Person>): void {
  if (!state) return;
  state = {
    ...state,
    people: state.people.map((person) => (person.id === id ? { ...person, ...partial } : person)),
  };
}

function nonGoogle(person: Person): DayEvent[] {
  return person.events.filter((event) => event.source !== "google");
}

function mergeGoogle(person: Person, events: DayEvent[]): DayEvent[] {
  return [...events, ...person.events.filter((event) => event.source === "google")];
}

function debounce(key: string, ms: number, fn: () => void): void {
  const existing = timers.get(key);
  if (existing) window.clearTimeout(existing);
  debounced.set(key, fn);
  timers.set(
    key,
    window.setTimeout(() => {
      debounced.delete(key);
      timers.delete(key);
      fn();
    }, ms),
  );
}

function flushDebounce(): void {
  for (const [key, fn] of debounced) {
    const timer = timers.get(key);
    if (timer) window.clearTimeout(timer);
    timers.delete(key);
    debounced.delete(key);
    fn();
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (response.status === 204) return null as T;
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error || "The household server rejected that.");
  return body as T;
}

function noteSnapshot(household: Household, mute: boolean): void {
  const sig = household.people
    .map((person) => [person.id, person.name, person.message, person.interruptibility, String(person.followCalendar)].join("\u001f"))
    .join("\u001e");
  if (!mute && lastSig && sig !== lastSig && loadPrefs().vibrate) navigator.vibrate?.(24);
  lastSig = sig;
}

function showBanner(text: string): void {
  banner = text;
  if (!committing && !rendering) render();
  window.setTimeout(() => {
    if (banner !== text) return;
    banner = null;
    document.querySelector(".toast")?.remove();
  }, 3600);
}

function loadPrefs(): DevicePrefs {
  try {
    const raw = localStorage.getItem(DEVICE_KEY);
    if (!raw) return { vibrate: true, hour12: null };
    const parsed = JSON.parse(raw) as Partial<DevicePrefs>;
    return {
      vibrate: parsed.vibrate !== false,
      hour12: parsed.hour12 === true ? true : parsed.hour12 === false ? false : null,
    };
  } catch {
    return { vibrate: true, hour12: null };
  }
}

function savePrefs(partial: Partial<DevicePrefs>): void {
  const next = { ...loadPrefs(), ...partial };
  try {
    localStorage.setItem(DEVICE_KEY, JSON.stringify(next));
  } catch {
    /* private mode can refuse storage; the shared board still works */
  }
  render();
}

function effectiveHour12(): boolean {
  const pref = loadPrefs().hour12;
  if (pref !== null) return pref;
  const cycle = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle;
  return cycle === "h12" || cycle === "h11";
}

function dayLabel(now: Date): string {
  return now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

function formatStamp(iso: string, hour12: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return formatMinutes(date.getHours() * 60 + date.getMinutes(), hour12);
}

function formatStatusWhen(iso: string, hour12: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = formatStamp(iso, hour12);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const day = date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  return `Set ${day}, ${time}`;
}

function formatSince(iso: string, hour12: boolean): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = formatStamp(iso, hour12);
  if (localYmd(date) === localYmd(new Date())) return `since ${time}`;
  return `since ${formatStatusWhen(iso, hour12).replace(/^Set /, "")}`;
}

function formatAt(date: Date, hour12: boolean): string {
  const time = formatMinutes(date.getHours() * 60 + date.getMinutes(), hour12);
  if (localYmd(date) === localYmd(new Date())) return `at ${time}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const day = date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  return `at ${day}, ${time}`;
}

function lighten(hex: string, white: number): string {
  const color = safeColor(hex).slice(1);
  const mix = (channel: number) => Math.round(parseInt(color.slice(channel, channel + 2), 16) * (1 - white) + 255 * white);
  return `#${[mix(0), mix(2), mix(4)].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function nextInkOf(person: Person): "light" | "dark" {
  if (person.background.image) return "dark";
  return prefersDarkInk(lighten(person.background.color, 0.38)) ? "dark" : "light";
}

function nextStyle(person: Person): string {
  const ink = nextInkOf(person) === "dark" ? "#1a1714" : "#fff";
  const image =
    person.background.image && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(person.background.image)
      ? person.background.image
      : null;
  if (image) {
    return `color:${ink};background-color:${lighten(person.background.color, 0.38)};background-image:linear-gradient(rgba(255,255,255,.55),rgba(255,255,255,.55)),url("${image}");background-size:cover;background-position:center`;
  }
  const color = lighten(person.background.color, 0.38);
  return `color:${ink};background-color:${color};background-image:none`;
}

function minutesToHm(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function uid(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function safeColor(value: string): string {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : "#3ea2b1";
}

function barInk(person: Person): "light" | "dark" {
  if (person.background.image) return "light";
  return prefersDarkInk(person.background.color) ? "dark" : "light";
}

function barStyle(person: Person): string {
  const color = safeColor(person.background.color);
  const image =
    person.background.image && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(person.background.image)
      ? person.background.image
      : null;
  if (image) return `background-color:${color};background-image:linear-gradient(rgba(0,0,0,.28),rgba(0,0,0,.28)),url("${image}")`;
  return `background-color:${color}`;
}

function icon(kind: Interruptibility): string {
  if (kind === "busy") {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.25" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 8.2V12l2.8 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  if (kind === "dnd") {
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.4 9.4a5.6 5.6 0 0 1 10.8-.6c.2 3.6 1.5 4.8 1.5 4.8H5.3s1.1-1.2 1.1-4.2Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M10 18.2a2 2 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M5 5.2 18.5 18.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
  }
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.25" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.2 12.2 10.8 14.8 15.8 9.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

async function compressImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not read that photo.");
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let quality = 0.72;
  let url = canvas.toDataURL("image/jpeg", quality);
  while (url.length > 450_000 && quality > 0.45) {
    quality -= 0.08;
    url = canvas.toDataURL("image/jpeg", quality);
  }
  if (url.length > 500_000) throw new Error("That photo is too big to save. Try a smaller one.");
  return url;
}

window.addEventListener("pagehide", () => {
  persistDialogEdits(true);
  persistPendingCreates();
  flushDebounce();
  if (!pickerTimer || !pickerPersonId) return;
  const id = pickerPersonId;
  stopPhotoPick();
  void fetch(`/api/people/${id}/photos/picker`, { method: "DELETE", keepalive: true });
});

async function startPhotoPick(personId: string): Promise<void> {
  const overrideFor = pickerOverrideFor;
  const started = await api<{ pickerUri: string; pollIntervalMs?: number }>(`/api/people/${personId}/photos/picker`, { method: "POST" });
  window.open(started.pickerUri, "_blank", "noopener");
  stopPhotoPick();
  pickerPersonId = personId;
  pickerOverrideFor = overrideFor;
  const startedAt = Date.now();
  const tick = async () => {
    if (Date.now() - startedAt > 5 * 60 * 1000) {
      stopPhotoPick(personId);
      showBanner("Photo picking timed out.");
      return;
    }
    const query = pickerOverrideFor ? "?apply=return" : "";
    const result = await api<{ done?: boolean; empty?: boolean; cancelled?: boolean; household?: Household; image?: string }>(
      `/api/people/${personId}/photos/picker${query}`,
    );
    if (result.cancelled) {
      pickerOverrideFor = null;
      stopPhotoPick();
      return;
    }
    if (result.done) {
      const targetId = pickerOverrideFor;
      pickerOverrideFor = null;
      stopPhotoPick();
      if (result.household) adoptServerHousehold(result.household, false);
      if (targetId && result.image) {
        const color = state?.people.find((person) => person.id === targetId)?.background.color ?? "#3ea2b1";
        setOverride(targetId, { color, image: result.image, gradient: null });
      } else render();
      if (result.empty) showBanner("No photo was chosen.");
    }
  };
  pickerTimer = window.setInterval(() => {
    void tick().catch(() => stopPhotoPick(personId));
  }, started.pollIntervalMs ?? 2500);
  render();
}

function stopPhotoPick(personId?: string): void {
  window.clearInterval(pickerTimer);
  pickerTimer = 0;
  const id = personId ?? pickerPersonId;
  pickerPersonId = null;
  pickerOverrideFor = null;
  if (personId && id) void api(`/api/people/${id}/photos/picker`, { method: "DELETE" }).catch(() => undefined);
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
