import { overrideShowsDot, viewerBackgroundScope } from "../background.ts";
import { applyPersonOrder, normalizeOrder } from "../order.ts";
import {
  dayPlan,
  displayedStatus,
  formatMinutes,
  handSetTimes,
  localYmd,
  parseHm,
  prefersDarkInk,
  routineFor,
  routinePlan,
  timeline,
  upcomingChange,
} from "../schedule.ts";
import type { DayRow, DisplayedStatus, Segment, Span } from "../schedule.ts";
import { normalizeStatusText } from "../status.ts";
import { INTERRUPT_ORDER, MAX_NOTE, MAX_PRESETS } from "../types.ts";
import type { Background, Block, DayEvent, Household, Interruptibility, Person } from "../types.ts";

const DEVICE_KEY = "household-device-v1";
const ORDER_BOOK_KEY = "whatsup-viewer-order-v1";
const BACKGROUND_BOOK_KEY = "whatsup-viewer-backgrounds-v1";
const SWATCHES = ["#3ea2b1", "#d17d83", "#41a777", "#d29d22", "#5e9bc9", "#bc7fc6", "#40a49a", "#d6856c"];

const INTERRUPT: Record<Interruptibility, { label: string; short: string }> = {
  available: { label: "Available", short: "Available" },
  busy: { label: "Busy", short: "Busy" },
  dnd: { label: "Do not disturb", short: "DND" },
};

type DayList = "today" | "weekday" | "weekend";

const DAY_LISTS: Array<[DayList, string]> = [
  ["today", "Today"],
  ["weekday", "Weekdays"],
  ["weekend", "Weekends"],
];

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
/** The preset row that is open in the editor. */
let openPresetId: string | null = null;
/** A preset being dragged by its grip. */
let presetDrag: { id: string; pointer: number } | null = null;
let editingEventId: string | null = null;
/** Which list the day editor shows: today, or one of the two routines. */
let dayTab: DayList = "today";
/** Which date the first tab shows: 0 is today, 1 is tomorrow, up to two weeks out. */
let dayOffset = 0;
const MAX_DAY_OFFSET = 20;
/** The block whose "Copy to" menu is open, as `${id}@${startMs}` so a repeating block is one row. */
let copyingKey: string | null = null;
/** Folds the person opened, so they stay open when the panel is drawn again. */
const openFolds = new Set<string>();
/** What the bars showed when they were last drawn. */
let shownSig = "";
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
/** Whose small Availability menu is open, from tapping the icon on their bar. */
let availabilityId: string | null = null;
let statusEditTarget: "now" | "next" | "later" = "now";
/**
 * What the Later popup edits: one of the day's blocks, a calendar event, or open time.
 * A routine block or open time becomes a block for that date alone once it changes; this then points at that block.
 */
type LaterTarget = {
  kind: Span["kind"] | "default";
  /** The block, one-day block, or calendar event. Null for open time. */
  id: string | null;
  date: string;
  start: string;
  end: string;
  message: string;
  interruptibility: Interruptibility;
  note: string;
  /** When it starts, to land the bar back on it after the popup closes. */
  at: number;
};
let laterTarget: LaterTarget | null = null;
let holdWantsNext = false;
let holdTimer = 0;
let holdPointer: number | null = null;
let holdStartX = 0;
let holdStartY = 0;
let suppressClick = false;
/** How far each bar has been swiped from now: 1 is the next item, -1 the one before. */
const peek = new Map<string, number>();
/** The bar that just moved, so it slides in from the side it came from. */
let slideFrom: { id: string; dir: 1 | -1 } | null = null;
let peekTimer = 0;
/** A sideways swipe in progress on a bar. */
let swipe: { id: string; pointer: number; x: number; y: number } | null = null;
let pullPointer: number | null = null;
let pullStartX = 0;
let pullStartY = 0;
let pullReady = false;
let refreshing = false;

app.addEventListener("click", onClick);
// A tap anywhere on a time field opens the time picker, not only the clock icon.
app.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.type !== "time" || target.disabled || target.readOnly) return;
  try {
    target.showPicker();
  } catch {
    // Older browsers, or a picker that is already open.
  }
});
app.addEventListener("change", onChange);
app.addEventListener("input", onInput);
app.addEventListener("submit", onSubmit);
app.addEventListener("focusout", () => {
  if (!rendering) flushDebounce();
});
app.addEventListener(
  "toggle",
  (event) => {
    const fold = event.target;
    if (!(fold instanceof HTMLDetailsElement) || !fold.isConnected || !fold.dataset.fold) return;
    if (fold.open) openFolds.add(fold.dataset.fold);
    else openFolds.delete(fold.dataset.fold);
  },
  true,
);
document.addEventListener("keydown", onKeyDown);
// The day plays on its own: redraw when a block starts or ends, or a timer runs out.
window.setInterval(playDay, 20_000);
let clockOpen = false;
window.setInterval(() => {
  const clock = document.querySelector<HTMLElement>(".clock");
  const text = clockText();
  if (clock && clock.textContent !== text) clock.textContent = text;
  const tip = document.querySelector<HTMLElement>(".clock-tip");
  const details = clockDetails();
  if (tip && tip.textContent !== details) tip.textContent = details;
}, 1000);
// 12- or 24-hour time changed in another tab on this device: redraw so the board matches the clock.
window.addEventListener("storage", (event) => {
  if (event.key === DEVICE_KEY && !shouldDeferRender()) render();
});
// A tap on the clock opens its details. A tap anywhere else closes them.
document.addEventListener("click", (event) => {
  const onClock = event.target instanceof Element && event.target.closest(".clock-wrap") !== null;
  if (!onClock && !clockOpen) return;
  clockOpen = onClock ? !clockOpen : false;
  const wrap = document.querySelector<HTMLElement>(".clock-wrap");
  wrap?.classList.toggle("open", clockOpen);
  wrap?.querySelector(".clock")?.setAttribute("aria-expanded", clockOpen ? "true" : "false");
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) playDay();
});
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
  const grip = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-preset-grip]") : null;
  if (grip?.dataset.presetGrip) {
    presetDrag = { id: grip.dataset.presetGrip, pointer: event.pointerId };
    grip.setPointerCapture(event.pointerId);
    grip.closest(".preset-row")?.classList.add("dragging");
    event.preventDefault();
    return;
  }
  armPull(event);
  if (!(event.target instanceof Element)) return;
  const swipeBar = event.target.closest<HTMLElement>(".bar");
  if (swipeBar?.dataset.person && !swipeBar.classList.contains("open") && !swipeBar.classList.contains("hidden-bar") && !event.target.closest(".panel, .status-edit")) {
    swipe = { id: swipeBar.dataset.person, pointer: event.pointerId, x: event.clientX, y: event.clientY };
  }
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
    openQuickSet(personId, wantsNext ? "next" : "now");
  }, 450);
}

/** The quick Set Now or Set Next popup on a bar, closing whatever else was open. */
function openQuickSet(personId: string, side: "now" | "next" | "later"): void {
  persistDialogEdits(true);
  persistPendingCreates();
  flushDebounce();
  statusEditId = personId;
  statusEditTarget = side;
  laterTarget = null;
  availabilityId = null;
  expandedId = null;
  editingPresets = false;
  editingEventId = null;
  render();
}

/** Moves one bar a step through its day. It returns to now on a tap, or by itself after 20 seconds. */
function shiftPeek(personId: string, dir: 1 | -1): void {
  const person = state?.people.find((item) => item.id === personId);
  if (!person || person.hidden || editingOrder) return;
  const { segments, current } = timeline(person, new Date());
  const offset = (peek.get(personId) ?? 0) + dir;
  if (!segments[current + offset]) return;
  if (offset === 0) peek.delete(personId);
  else peek.set(personId, offset);
  slideFrom = { id: personId, dir };
  armPeekTimer();
  render();
  slideFrom = null;
}

function armPeekTimer(): void {
  window.clearTimeout(peekTimer);
  peekTimer = window.setTimeout(() => {
    if (peek.size === 0) return;
    peek.clear();
    if (!shouldDeferRender() && !expandedId && !statusEditId && !availabilityId) render();
  }, 20_000);
}

/** The Later popup for one item on a swiped bar, closing whatever else was open. */
function openLaterEdit(person: Person, segment: Segment): void {
  const target = laterTargetOf(segment);
  if (!target) return;
  openQuickSet(person.id, "later");
  laterTarget = target;
  render();
}

function laterTargetOf(segment: Segment): LaterTarget | null {
  const clock = (ms: number) => quarterClock(nextTimeValue(new Date(ms).toISOString())) ?? "";
  const span = segment.span;
  if (span && (segment.source === "block" || segment.source === "calendar")) {
    return {
      kind: span.kind,
      id: span.id,
      date: localYmd(new Date(span.startMs)),
      start: clock(span.startMs),
      end: clock(span.endMs),
      message: span.title,
      interruptibility: span.interruptibility,
      note: span.note,
      at: span.startMs,
    };
  }
  if (segment.source !== "default") return null;
  const startMs = segment.start.getTime();
  return {
    kind: "default",
    id: null,
    date: localYmd(segment.start),
    start: clock(startMs),
    end: clock(segment.end?.getTime() ?? startMs + 60 * 60_000),
    message: segment.message.trim(),
    interruptibility: segment.interruptibility,
    note: "",
    at: startMs,
  };
}

/** After a Later edit, the bar stays swiped to that item. */
function peekAt(person: Person, at: number): void {
  const { segments, current } = timeline(person, new Date());
  const index = segments.findIndex((segment) => segment.start.getTime() <= at && (segment.end === null || at < segment.end.getTime()));
  if (index < 0 || index === current) peek.delete(person.id);
  else peek.set(person.id, index - current);
  armPeekTimer();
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
  if (presetDrag && event.pointerId === presetDrag.pointer) {
    const list = document.querySelector<HTMLElement>(".preset-list");
    const dragging = list?.querySelector<HTMLElement>(`[data-preset-id="${CSS.escape(presetDrag.id)}"]`);
    if (!list || !dragging) return;
    event.preventDefault();
    let placed = false;
    for (const row of Array.from(list.querySelectorAll<HTMLElement>(".preset-row"))) {
      if (row === dragging) continue;
      const rect = row.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) {
        list.insertBefore(dragging, row);
        placed = true;
        break;
      }
    }
    if (!placed) list.appendChild(dragging);
    return;
  }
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
  if (presetDrag && event.pointerId === presetDrag.pointer) {
    const list = document.querySelector<HTMLElement>(".preset-list");
    const personId = list?.closest<HTMLElement>("[data-person]")?.dataset.person;
    const person = state?.people.find((item) => item.id === personId);
    list?.querySelector(".preset-row.dragging")?.classList.remove("dragging");
    presetDrag = null;
    if (!list || !person) return;
    reorderPresets(person, Array.from(list.querySelectorAll<HTMLElement>(".preset-row")).map((row) => row.dataset.presetId ?? ""));
    return;
  }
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
  if (swipe && swipe.pointer === event.pointerId) {
    const dx = event.clientX - swipe.x;
    const dy = event.clientY - swipe.y;
    const id = swipe.id;
    swipe = null;
    // A clear sideways move: left shows what comes next, right what came before.
    if (event.type === "pointerup" && Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      // Skip the click this swipe may produce, but only that one: a swipe that ends elsewhere makes none.
      suppressClick = true;
      window.setTimeout(() => {
        suppressClick = false;
      }, 50);
      cancelHold();
      shiftPeek(id, dx < 0 ? 1 : -1);
      return;
    }
  }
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

/** Only you set your own status. A browser that has not chosen who it is can still set anyone's. */
function canSetStatus(person: Person): boolean {
  return !session.personId || isSelf(person);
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

function boardSig(household: Household): string {
  const now = new Date();
  return household.people
    .map((person) => {
      const display = displayedStatus(person, now);
      const next = upcomingChange(person, now);
      return [person.id, display.message, display.interruptibility, display.since?.getTime() ?? "", next?.message ?? "", next?.at.getTime() ?? ""].join("\u001f");
    })
    .join("\u001e");
}

function playDay(): void {
  if (!state || boardLocked()) return;
  // An open editor is left alone. It is drawn fresh when it closes.
  if (expandedId || statusEditId || availabilityId || editingOrder || holdPointer !== null || shouldDeferRender()) return;
  if (boardSig(state) !== shownSig) render();
}

function render(): void {
  if (!app) return;
  // Nothing stays open on a bar the viewer can no longer see.
  const hiddenIds = new Set((state?.people ?? []).filter((person) => person.hidden).map((person) => person.id));
  if (expandedId && hiddenIds.has(expandedId)) expandedId = null;
  if (statusEditId && hiddenIds.has(statusEditId)) statusEditId = null;
  if (availabilityId && hiddenIds.has(availabilityId)) availabilityId = null;
  rendering = true;
  try {
    if (pending && state && !shouldDeferRender()) {
      noteSnapshot(pending, false);
      adoptServerHousehold(pending, false);
      pending = null;
    }
    const scroll = document.querySelector<HTMLElement>(".panel")?.scrollTop ?? 0;
    app.innerHTML = view();
    shownSig = state ? boardSig(state) : "";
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
  const open = expandedId || statusEditId || availabilityId ? " has-open" : "";
  return `<main class="stage">
    <h1 class="sr-only">Household status</h1>
    ${identityBar()}
    ${refreshing ? `<p class="who-note" role="status">Refreshing…</p>` : ""}
    ${offline ? `<p class="offline" role="status">Can't reach the household server.</p>` : ""}
    ${editingOrder ? `<p class="who-note">Drag a handle to reorder. Only you see this order.</p>` : ""}
    ${session.personId && !editingOrder ? `<p class="who-note">Tap Now or Next to set it, the icon for availability, or your name for everything else. Swipe any bar to see earlier and later.</p>` : ""}
    <div class="board${open}${editingOrder ? " editing" : ""}">
      ${applyPersonOrder(state.people, viewerOrder).map((person) => personBar(person)).join("")}
    </div>
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </main>`;
}

function signInScreen(): string {
  return `<main class="stage">
    <div class="who"><div class="who-main">${appMark()}<span>Household</span></div>${clockHtml()}</div>
    <div class="board single">
    <h1 class="solo">Sign in with Google</h1>
    <p class="hint">Use the Google account for your place on this board. An account that is not part of the household cannot open it.</p>
    <a class="btn" href="/api/auth/google/start">Sign in with Google</a>
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </div></main>`;
}

function closedScreen(): string {
  return `<main class="stage">
    <div class="who"><div class="who-main">${appMark()}<span>Household</span></div>${clockHtml()}</div>
    <div class="board single">
    <h1 class="solo">Sign-in is not set up</h1>
    <p class="hint">This server is not configured for Google sign-in, so the board stays hidden.</p>
  </div></main>`;
}

function versionMark(): string {
  return `<span class="version">${esc(session.version || "1.0.0")}</span>`;
}

function clockText(): string {
  const now = new Date();
  return formatMinutes(now.getHours() * 60 + now.getMinutes(), effectiveHour12());
}

/** "Wednesday, December 9, 2026 at 4:12 PM MST" */
function clockDetails(): string {
  const now = new Date();
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: effectiveHour12(),
    timeZoneName: "short",
  }).format(now);
}

/**
 * The current time, large, at the right of the banner, with the app version centered under it.
 * Hover or tap shows the full date, time, and time zone.
 * A one-second tick keeps both right without redrawing the board.
 */
function clockHtml(): string {
  return `<span class="clock-wrap${clockOpen ? " open" : ""}">
      <button class="clock" type="button" aria-expanded="${clockOpen ? "true" : "false"}" aria-describedby="clock-tip">${esc(clockText())}</button>
      ${versionMark()}
      <span class="clock-tip" id="clock-tip" role="tooltip">${esc(clockDetails())}</span>
    </span>`;
}

function appMark(): string {
  return `<img class="app-mark" src="/clock.svg" alt="" width="28" height="28">`;
}

function identityBar(): string {
  if (!session.oauthConfigured) {
    return `<div class="who">
      <div class="who-main">
      ${appMark()}
      <label class="who-pick">Google sign-in is not set up. This browser is
        <select data-field="dev-person" aria-label="Who this browser is">
          ${session.personId ? "" : `<option value="" selected disabled>everyone</option>`}
          ${session.people.map((person) => `<option value="${esc(person.id)}"${person.id === session.personId ? " selected" : ""}>${esc(person.name)}</option>`).join("")}
        </select>
      </label>
      <span class="who-actions">
        <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
        <button type="button" data-action="refresh-board">Refresh</button>
      </span>
      </div>
      ${clockHtml()}
    </div>`;
  }
  const name = session.people.find((person) => person.id === session.personId)?.name ?? "Signed in";
  return `<div class="who">
    <div class="who-main">
    ${appMark()}
    <span>${esc(name)}${session.email ? `<span class="who-email"> · ${esc(session.email)}</span>` : ""}</span>
    <span class="who-actions">
      <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
      <button type="button" data-action="refresh-board">Refresh</button>
      <button type="button" data-action="sign-out">Sign out</button>
    </span>
    </div>
    ${clockHtml()}
  </div>`;
}

function personBar(person: Person): string {
  const now = new Date();
  const hour12 = effectiveHour12();
  const display = displayedStatus(person, now);
  const next = upcomingChange(person, now);
  const sheetOpen = expandedId === person.id;
  const popupOpen = statusEditId === person.id;
  const menuOpen = availabilityId === person.id;
  const open = sheetOpen || popupOpen || menuOpen;
  // Your own bar: tap Now or Next to set it, the icon for availability, the name for everything. Others' bars open their day.
  const quick = canSetStatus(person);
  const background = shownBackground(person);
  const painted = { ...person, background };
  const ink = barInk(painted);
  const message = display.message.trim();
  // Each face shows when it started and, when the day says so, when it ends.
  const after = next ? upcomingChange(person, next.at) : null;
  const since = display.since && next ? timeRange(display.since, next.at, hour12) : display.since ? formatSince(display.since.toISOString(), hour12) : "";
  const nextWhen = next ? (after ? timeRange(next.at, after.at, hour12) : formatAt(next.at, hour12)) : "";
  const dot = overrideShowsDot(person.background, viewerBackgrounds[person.id], session.personId === person.id);
  const nextInk = nextInkOf(painted);
  const showNext = person.showNext !== false;
  const showingSplit = showNext && !open;
  const nameRail = `<button class="name-rail" type="button" data-action="toggle" aria-expanded="${sheetOpen ? "true" : "false"}" aria-label="${esc(person.name)}. ${sheetOpen ? "Close the day" : "Show the day"}"><span class="name-line"><span class="name-text">${esc(person.name)}</span>${dot ? `<span class="override-dot" aria-hidden="true"></span>` : ""}</span></button>`;
  if (person.hidden) {
    return `<article class="bar hidden-bar" data-person="${esc(person.id)}" data-ink="${ink}" style="${barStyle(painted)}">
    ${editingOrder ? `<button type="button" class="drag-handle" data-drag-handle aria-label="Drag ${esc(person.name)}"><i></i><i></i><i></i></button>` : ""}
    <div class="name-rail"><span class="name-line"><span class="name-text">${esc(person.name)}</span></span></div>
    <div class="now"><p class="message empty">Not shared with you</p></div>
  </article>`;
  }
  const offset = open || editingOrder ? 0 : (peek.get(person.id) ?? 0);
  if (offset !== 0) {
    const { segments, current } = timeline(person, now);
    const primary = segments[current + offset];
    if (primary) return peekBar(person, painted, ink, nameRail, showNext, primary, segments[current + offset + 1] ?? null, now, hour12, quick);
  }
  const nowFace = `<button class="now" type="button" data-action="${quick ? "quick-now" : "toggle"}" aria-label="${esc(person.name)} now: ${esc(message || "No status")}, ${esc(INTERRUPT[display.interruptibility].label)}${since ? `, ${since}` : ""}${display.note ? `. ${esc(display.note)}` : ""}. ${quick ? "Set Now" : "Show the day"}">
            ${showNext ? `<span class="kicker">Now</span>` : ""}
            ${display.fromCalendar ? `<p class="from-cal">From calendar</p>` : ""}
            <p class="message${message ? "" : " empty"}">${esc(message || "Add a status")}</p>
            ${since ? `<p class="when">${esc(since)}</p>` : ""}
            ${cardNote(display.note)}
          </button>`;
  const nextFace = showNext
    ? `<button class="next" type="button" data-action="${quick ? "quick-next" : "toggle"}" data-next-ink="${nextInk}" style="${nextStyle(painted)}" aria-label="${esc(person.name)} next: ${esc(next ? `${next.message}, ${INTERRUPT[next.interruptibility].label}, ${nextWhen}${next.note ? `. ${next.note}` : ""}` : "Nothing scheduled")}">
            <span class="next-copy">
              <span class="kicker">Next</span>
              <p class="message${next ? "" : " empty"}">${esc(next ? next.message : "Nothing scheduled")}</p>
              ${next ? `<p class="when">${esc(nextWhen)}</p>` : ""}
              ${cardNote(next?.note)}
            </span>
            ${next ? `<span class="next-mark" data-state="${next.interruptibility}" aria-hidden="true"><span class="glyph quiet">${icon(next.interruptibility)}</span></span>` : ""}
          </button>`
    : "";
  const railInner = `<span class="glyph">${icon(display.interruptibility)}</span>
      <span class="word">${esc(INTERRUPT[display.interruptibility].short)}</span>`;
  const availability = quick
    ? `<button class="status-rail" type="button" data-action="availability-menu" aria-haspopup="dialog" aria-expanded="${menuOpen ? "true" : "false"}" aria-label="${esc(person.name)}, ${esc(INTERRUPT[display.interruptibility].label)}. Set availability">
      ${railInner}
    </button>`
    : `<div class="status-rail" role="img" aria-label="${esc(person.name)}, ${esc(INTERRUPT[display.interruptibility].label)}">
      ${railInner}
    </div>`;
  const middle =
    popupOpen
      ? `${presetHoldPanel(person)}${availability}`
      : menuOpen
        ? `${availabilityMenu(person, display)}${availability}`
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
  const slideBack = slideFrom?.id === person.id ? (slideFrom.dir === 1 ? " slide-next" : " slide-prev") : "";
  return `<article class="bar${open ? " open" : ""}${showingSplit ? " split" : ""}${slideBack}" data-person="${esc(person.id)}" data-show-next="${showNext ? "true" : "false"}" data-state="${display.interruptibility}" data-ink="${ink}" style="${barStyle(painted)}">
    ${editingOrder ? `<button type="button" class="drag-handle" data-drag-handle aria-label="Drag ${esc(person.name)}"><i></i><i></i><i></i></button>` : ""}
    ${nameRail}
    ${middle}
  </article>`;
}

/** A block's note, at the bottom of a face on the bar. */
function cardNote(note: string | undefined): string {
  return note ? `<p class="card-note">${esc(note)}</p>` : "";
}

/**
 * A bar swiped away from now: the item it landed on, and the one after it on the Next side.
 * On your own bar, tapping something later edits it and tapping Now sets it. Anything else returns to now.
 */
function peekBar(
  person: Person,
  painted: Person,
  ink: "light" | "dark",
  nameRail: string,
  showNext: boolean,
  primary: Segment,
  secondary: Segment | null,
  now: Date,
  hour12: boolean,
  quick: boolean,
): string {
  const label = (segment: Segment) =>
    segment.end && segment.end.getTime() <= now.getTime() ? "Earlier" : segment.start.getTime() <= now.getTime() ? "Now" : "Later";
  const when = (segment: Segment) =>
    segment.end ? timeRange(segment.start, segment.end, hour12) : label(segment) === "Later" ? formatAt(segment.start, hour12) : formatSince(segment.start.toISOString(), hour12);
  const describe = (segment: Segment) =>
    `${label(segment)}: ${segment.message || "No status"}, ${INTERRUPT[segment.interruptibility].label}, ${when(segment)}${segment.note ? `. ${segment.note}` : ""}`;
  // A planned Next later on opens Set Next. A block, calendar event, or open time opens Later.
  const tap = (segment: Segment): { action: string; say: string } =>
    !quick || label(segment) === "Earlier"
      ? { action: "peek-reset", say: "Back to now" }
      : label(segment) === "Now"
        ? { action: "quick-now", say: "Set Now" }
        : segment.source === "status"
          ? { action: "quick-next", say: "Set Next" }
          : { action: "edit-later", say: segment.source === "calendar" ? "Change availability" : "Edit" };
  const primaryTap = tap(primary);
  const secondaryTap = secondary ? tap(secondary) : { action: "peek-reset", say: "Back to now" };
  const face = `<button class="now" type="button" data-action="${primaryTap.action}" data-at="${primary.start.getTime()}" aria-label="${esc(person.name)} ${esc(describe(primary))}. ${primaryTap.say}">
            <span class="kicker">${label(primary)}</span>
            <p class="message${primary.message ? "" : " empty"}">${esc(primary.message || "No status")}</p>
            <p class="when">${esc(when(primary))}</p>
            ${cardNote(primary.note)}
          </button>`;
  const rail = `<div class="status-rail" role="img" aria-label="${esc(INTERRUPT[primary.interruptibility].label)}">
      <span class="glyph">${icon(primary.interruptibility)}</span>
      <span class="word">${esc(INTERRUPT[primary.interruptibility].short)}</span>
    </div>`;
  const nextFace = showNext
    ? `<button class="next" type="button" data-action="${secondaryTap.action}" data-at="${secondary?.start.getTime() ?? ""}" data-next-ink="${nextInkOf(painted)}" style="${nextStyle(painted)}" aria-label="${esc(person.name)} ${esc(secondary ? describe(secondary) : "Nothing after this")}. ${secondaryTap.say}">
            <span class="next-copy">
              <span class="kicker">${secondary ? label(secondary) : "Later"}</span>
              <p class="message${secondary ? "" : " empty"}">${esc(secondary ? secondary.message || "No status" : "Nothing after this")}</p>
              ${secondary ? `<p class="when">${esc(when(secondary))}</p>` : ""}
              ${cardNote(secondary?.note)}
            </span>
            ${secondary ? `<span class="next-mark" data-state="${secondary.interruptibility}" aria-hidden="true"><span class="glyph quiet">${icon(secondary.interruptibility)}</span></span>` : ""}
          </button>`
    : "";
  const slide = slideFrom?.id === person.id ? (slideFrom.dir === 1 ? " slide-next" : " slide-prev") : "";
  return `<article class="bar peeking${showNext ? " split" : ""}${slide}" data-person="${esc(person.id)}" data-show-next="${showNext ? "true" : "false"}" data-state="${primary.interruptibility}" data-ink="${ink}" style="${barStyle(painted)}">
    ${nameRail}
    ${showNext ? `<div class="now-side">${face}${rail}</div>${nextFace}` : `${face}${rail}`}
  </article>`;
}

function panelHtml(person: Person, now: Date): string {
  const hour12 = effectiveHour12();
  const accent = safeColor(person.background.color);
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="Setup" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <span class="section-label">Setup</span>
      ${closeButton("collapse")}
    </div>
    <section class="my-day">
      <h3 class="section-label">My day</h3>
      ${dayHtml(person, now, hour12)}
    </section>
    ${statusEditorHint()}
    <label class="check"><input data-field="show-next" type="checkbox" ${person.showNext !== false ? "checked" : ""}> <span>Show Next on my bar</span></label>
    <h3 class="section-label">Name on the bar</h3>
    <label class="field">Shown on the side
      <input data-field="name" type="text" maxlength="40" autocomplete="name" value="${esc(person.name)}">
    </label>
    <h3 class="section-label">Color</h3>
    ${backgroundControls(person.background, "shared", { google: person.hasPhotos, picking: pickerPersonId === person.id && !pickerOverrideFor })}
    ${person.googleEmail ? `<p class="hint">Google account ${esc(person.googleEmail)}.</p><div class="actions"><button class="btn ghost" type="button" data-action="disconnect-google">Disconnect</button></div>` : ""}
    <details class="fold" ${foldOpen("sharing")}>
      <summary>Sharing</summary>
      <p class="hint">Who can see my status and my day. Anyone you uncheck still sees your name and color, but not what you are doing.</p>
      ${(state?.people ?? [])
        .filter((other) => other.id !== person.id)
        .map(
          (other) =>
            `<label class="check"><input data-field="share" data-share="${esc(other.id)}" type="checkbox" ${person.hiddenFrom.includes(other.id) ? "" : "checked"}> <span>${esc(other.name)}</span></label>`,
        )
        .join("")}
    </details>
    <details class="fold" ${foldOpen("calendar")}>
      <summary>Calendar</summary>
      ${calendarHtml(person, hour12)}
    </details>
    <details class="fold" data-fold="default" ${editingPresets || openFolds.has("default") ? "open" : ""}>
      <summary>Default status</summary>
      <p class="hint">Shown whenever nothing else is on your day.</p>
      <label class="field">Message
        <input data-field="default-message" type="text" maxlength="140" value="${esc(person.defaultMessage)}" placeholder="Open">
      </label>
      ${interruptPicks("default-interrupt", person.defaultInterruptibility, "Default availability")}
      <label class="field">Revert after minutes
        <input data-field="default-duration" type="number" min="1" max="10080" inputmode="numeric" placeholder="Blank waits for the next block" value="${person.defaultDurationMinutes ?? ""}">
      </label>
      <p class="hint">A status you set by hand ends after this many minutes, or when your next block starts, whichever comes first. Blank means it stays until the next block.</p>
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

function statusEditorHint(): string {
  return `<p class="hint">Changes save as you go. Escape closes this.</p>`;
}

/**
 * Presets, status, availability, start time, and Clear. Shared by both popups and other people's panels.
 * Other people may only set the words and the availability, so `own` false leaves out the rest.
 */
function statusFields(person: Person, side: "now" | "next", presetAction: string, own = true): string {
  const next = side === "next";
  // Now starts from what the bar shows, which may be a block or the default rather than a status set by hand.
  const shown = displayedStatus(person, new Date());
  // With nothing planned, Next starts from what the board shows next, the same way Now starts from what the bar shows.
  const coming = next && !person.nextMessage ? upcomingChange(person, new Date()) : null;
  const comingEnd = coming ? upcomingChange(person, coming.at) : null;
  const clockOf = (at: Date) => quarterClock(nextTimeValue(at.toISOString())) ?? "";
  const message = next ? (person.nextMessage ?? coming?.message ?? "") : shown.message.trim();
  const interrupt = next ? (person.nextInterruptibility ?? coming?.interruptibility ?? "available") : shown.interruptibility;
  const current = next ? (message ? { message, interruptibility: interrupt } : null) : { message, interruptibility: interrupt };
  const timeValue = next
    ? coming
      ? clockOf(coming.at)
      : (quarterClock(nextTimeValue(person.nextAt)) ?? nextTimeValue(person.nextAt))
    : nowStartValue(shown.since?.toISOString() ?? null);
  const endValue = next ? (coming ? (comingEnd ? clockOf(comingEnd.at) : "") : nextEndValue(person)) : nowEndValue(person, shown);
  const note = next ? (coming ? coming.note : (person.nextNote ?? "")) : shown.note;
  return `<div class="chips">
      ${presetChoices(person, presetAction, current)}
      ${own ? presetAdder() : ""}
    </div>
    <label class="field">Status
      <input data-field="${next ? "next-message" : "message"}" type="text" maxlength="140" data-saved="${esc(message)}" data-saved-interrupt="${interrupt}" value="${esc(message)}" placeholder="${next ? "What comes next?" : "What are you doing?"}">
    </label>
    ${
      own
        ? `<label class="field">Note
      <input data-field="${next ? "next-note" : "now-note"}" type="text" maxlength="${MAX_NOTE}" data-saved="${esc(note)}" value="${esc(note)}" placeholder="Optional. Shown at the bottom of your bar" autocomplete="off">
    </label>`
        : ""
    }
    <div class="picks">
      ${interruptPicksInner(next ? "choose-next-interrupt" : "choose-now-interrupt", interrupt)}
    </div>
    ${
      own
        ? `<div class="times">
      <label class="field">Starts at
        <input data-field="${next ? "next-time" : "now-time"}" type="time" step="900" data-saved="${esc(timeValue)}" value="${esc(timeValue)}">
      </label>
      <label class="field">Ends at
        <input data-field="${next ? "next-end" : "now-end"}" type="time" step="900" data-saved="${esc(endValue)}" value="${esc(endValue)}">
      </label>
      ${next ? (coming ? `<p class="hint next-when">This is what your day has next. Change anything here to plan your own Next.</p>` : nextWhenHint(person)) : ""}
    </div>`
        : ""
    }
    ${next && person.nextMessage ? `<button class="btn ghost" type="button" data-action="clear-next">Clear</button>` : ""}`;
}

/** Just availability: the words on the bar stay as they are. */
function availabilityMenu(person: Person, display: DisplayedStatus): string {
  const accent = safeColor(person.background.color);
  const message = display.message.trim();
  return `<div class="status-edit availability-menu" role="dialog" aria-modal="true" aria-label="Availability" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="status-edit-title">Availability</p>
      ${closeButton("close-availability")}
    </div>
    <p class="hint">${message ? `Keeps “${esc(message)}” and changes how reachable you are.` : "Set a status first, then its availability."}</p>
    <div class="picks">${interruptPicksInner("set-availability", display.interruptibility)}</div>
  </div>`;
}

function presetHoldPanel(person: Person): string {
  if (statusEditTarget === "later" && laterTarget) return laterPanel(person, laterTarget);
  const nextMode = statusEditTarget === "next";
  const side = nextMode ? "next" : "now";
  const accent = safeColor(person.background.color);
  return `<div class="status-edit" role="dialog" aria-modal="true" aria-label="${nextMode ? "Set Next" : "Set Now"}" data-edit-target="${side}" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="status-edit-title">${nextMode ? "Set Next" : "Set Now"}</p>
      ${closeButton("close-status-edit")}
    </div>
    <div class="status-fields" data-side="${side}">
      ${statusFields(person, side, "use-status-choice")}
    </div>
    ${statusEditorHint()}
  </div>`;
}

/** Edits one block later in the day, for that day only. A calendar event only takes a new availability. */
function laterPanel(person: Person, target: LaterTarget): string {
  const accent = safeColor(person.background.color);
  const day = dayNameOf(target.date);
  const body =
    target.kind === "calendar"
      ? `<p class="later-what">${esc(target.message)}</p>
    <p class="hint">${esc(timeRange(clockOn(target.date, target.start), clockOn(target.date, target.end, target.start), effectiveHour12()))}. From your calendar, so its words and times change there. The availability you pick here stays with this event.</p>
    <div class="picks" data-event="${esc(target.id ?? "")}">${interruptPicksInner("calendar-availability", target.interruptibility)}</div>`
      : `<form class="status-fields" data-later>
      <div class="chips">${presetChoices(person, "fill-later", { message: target.message, interruptibility: target.interruptibility })}</div>
      <label class="field">Status
        <input name="title" type="text" maxlength="140" value="${esc(target.message)}" placeholder="What's happening" autocomplete="off">
      </label>
      <label class="field">Note
        <input name="note" type="text" maxlength="${MAX_NOTE}" value="${esc(target.note)}" placeholder="Optional. Shown at the bottom of your bar" autocomplete="off">
      </label>
      <div class="picks">${interruptPicksInner("choose-later-interrupt", target.interruptibility)}</div>
      <div class="times">
        <label class="field">Starts at <input name="start" data-field="block-time" type="time" step="900" value="${esc(target.start)}"></label>
        <label class="field">Ends at <input name="end" data-field="block-time" type="time" step="900" value="${esc(target.end)}"></label>
      </div>
      <p class="hint">${
        target.kind === "routine"
          ? `Changes apply to ${esc(day)} only. Your ${routineFor(clockOn(target.date, target.start))} routine stays as it is.`
          : target.kind === "default"
            ? `Fills this open time on ${esc(day)} only.`
            : `This block is on ${esc(day)} only.`
      }</p>
    </form>`;
  return `<div class="status-edit" role="dialog" aria-modal="true" aria-label="Edit Later" data-edit-target="later" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="status-edit-title">Later</p>
      ${closeButton("close-status-edit")}
    </div>
    ${body}
    ${statusEditorHint()}
  </div>`;
}

/** A wall-clock time on a date. With `after`, a time at or before it is on the next day. */
function clockOn(date: string, clock: string, after?: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const minutes = parseHm(clock) ?? 0;
  const next = after !== undefined && minutes <= (parseHm(after) ?? 0) ? 1 : 0;
  return new Date(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + next, Math.floor(minutes / 60), minutes % 60);
}

/** "today", "tomorrow", or the weekday and date. */
function dayNameOf(date: string): string {
  const today = new Date();
  if (date === localYmd(today)) return "today";
  if (date === localYmd(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))) return "tomorrow";
  return clockOn(date, "12:00").toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/**
 * Saves the Later popup. A one-day block changes in place. A routine block or open time
 * becomes a block for that date, which stands in for the routine block there.
 */
function persistLater(person: Person, root: HTMLElement, closing: boolean): void {
  const target = laterTarget;
  const form = root.querySelector<HTMLFormElement>("form[data-later]");
  if (!target || !form || target.kind === "calendar") return;
  const data = new FormData(form);
  const title = String(data.get("title") || "").replace(/\s+/g, " ").trim().slice(0, 140);
  const note = cleanNote(String(data.get("note") || ""));
  const interruptibility = selectedInterrupt(form, "choose-later-interrupt") ?? target.interruptibility;
  const start = quarterClock(String(data.get("start") || "")) ?? "";
  const end = quarterClock(String(data.get("end") || "")) ?? "";
  if (title === target.message && note === target.note && interruptibility === target.interruptibility && start === target.start && end === target.end) return;
  if (!title || parseHm(start) === null || parseHm(end) === null || start === end) {
    if (closing) showBanner(title ? "A block needs a start time and a different end time." : "A block needs words.");
    return;
  }
  // Blocks for one date are done once that date has passed. Yesterday's may still be running past midnight.
  const now = new Date();
  const yesterday = localYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  let events = nonGoogle(person).filter((item) => item.date !== null && item.date >= yesterday);
  const fields = { title, interruptibility, startTime: start, endTime: end, allDay: false };
  let id = target.id ?? "";
  if (target.kind === "today") {
    if (!events.some((item) => item.id === id)) return;
    events = events.map((item) => (item.id === id ? withNote({ ...item, ...fields }, note) : item));
  } else {
    id = uid();
    const added: DayEvent = {
      id,
      ...fields,
      source: "manual",
      date: target.date,
      endDate: null,
      start: null,
      end: null,
      ...(target.kind === "routine" && target.id ? { replaces: target.id } : {}),
    };
    events = [...events, withNote(added, note)];
  }
  laterTarget = { ...target, kind: "today", id, message: title, note, interruptibility, start, end, at: clockOn(target.date, start).getTime() };
  savePatch(person.id, { events }, { events: mergeGoogle(person, events) }, false);
}

/** A calendar event's availability, kept on that event when the calendar loads again. */
function setCalendarAvailability(person: Person, id: string, interruptibility: Interruptibility): void {
  if (laterTarget?.id === id) laterTarget = { ...laterTarget, interruptibility };
  const events = person.events.map((item) => (item.id === id && item.source === "google" ? { ...item, interruptibility } : item));
  savePatch(person.id, { calendarAvailability: { id, interruptibility } }, { events });
}

/** A calendar event in the day list, open to change its availability. */
function calendarEditRow(span: Span): string {
  return `<div class="agenda-row editing" role="row"><div class="stack" role="cell">
    <p class="later-what">${esc(span.title)}</p>
    <p class="hint">From your calendar, so its words and times change there. The availability you pick here stays with this event.</p>
    <div class="picks" data-event="${esc(span.id)}">${interruptPicksInner("calendar-availability", span.interruptibility)}</div>
    <div class="actions"><button class="btn" type="button" data-action="close-edit">Done</button></div>
  </div></div>`;
}

function sameStatusText(a: string, b: string): boolean {
  return normalizeStatusText(a) === normalizeStatusText(b);
}

/** At most one preset is the current status. */
function selectedPresetId(
  presets: Array<{ id: string; text: string; interruptibility: Interruptibility }>,
  current: { message: string; interruptibility: Interruptibility } | null | undefined,
): string | null {
  const message = current?.message.replace(/\s+/g, " ").trim() ?? "";
  if (!current || !message) return null;
  return presets.find((preset) => sameStatusText(preset.text, message) && preset.interruptibility === current.interruptibility)?.id ?? null;
}

function presetAdder(): string {
  return `<span class="preset-adder"><button class="chip plus" type="button" data-action="start-add-preset" aria-label="New preset">+</button><div class="new-preset" hidden><label class="field">Status<input data-field="new-preset-label" type="text" maxlength="140" placeholder="Status" enterkeyhint="done"></label><p class="hint">It is added when you leave this field.</p></div></span>`;
}

function presetChoices(
  person: Person,
  action = "apply-preset",
  current?: { message: string; interruptibility: Interruptibility } | null,
): string {
  const chosen = selectedPresetId(person.presets, current);
  const chips = person.presets.map((preset) => {
    const on = preset.id === chosen;
    return `<button class="chip${on ? " active" : ""}" type="button" data-action="${action}" data-preset="${esc(preset.id)}" data-message="${esc(preset.text)}" data-interrupt="${preset.interruptibility}">${esc(preset.text)}</button>`;
  });
  // The default status ("Open") is always a choice, first, unless a preset already has its words.
  const fallback = person.defaultMessage.replace(/\s+/g, " ").trim();
  if (fallback && !person.presets.some((preset) => sameStatusText(preset.text, fallback))) {
    const on =
      !chosen && !!current && sameStatusText(current.message, fallback) && current.interruptibility === person.defaultInterruptibility;
    chips.unshift(
      `<button class="chip${on ? " active" : ""}" type="button" data-action="${action}" data-builtin="default" data-message="${esc(fallback)}" data-interrupt="${person.defaultInterruptibility}">${esc(fallback)}</button>`,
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

/** Says which day a planned Next is on, and what the board shows before it. */
function nextWhenHint(person: Person): string {
  if (!person.nextMessage || !person.nextAt) return "";
  const at = new Date(person.nextAt);
  const now = new Date();
  const notes: string[] = [];
  if (localYmd(at) !== localYmd(now)) {
    const tomorrow = localYmd(at) === localYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    notes.push(`Starts ${tomorrow ? "tomorrow" : at.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}.`);
  }
  const first = upcomingChange(person, now);
  if (first && first.at.getTime() < at.getTime()) {
    notes.push(`Before then, the board shows “${first.message}” ${formatAt(first.at, effectiveHour12())}.`);
  }
  return notes.length ? `<p class="hint next-when">${esc(notes.join(" "))}</p>` : "";
}

/** Now ends at its typed end, or when the bar will next change. Blank when nothing changes. */
function nowEndValue(person: Person, shown: DisplayedStatus): string {
  if (shown.source === "status" && person.statusEndChosen && person.statusExpiresAt) return quarterClock(nextTimeValue(person.statusExpiresAt)) ?? "";
  const change = upcomingChange(person, new Date());
  return change ? (quarterClock(nextTimeValue(change.at.toISOString())) ?? "") : "";
}

/** Next ends at its typed end, or at the change after it starts. */
function nextEndValue(person: Person): string {
  if (!person.nextMessage || !person.nextAt) return "";
  if (person.nextEndsAt) return quarterClock(nextTimeValue(person.nextEndsAt)) ?? "";
  const change = upcomingChange(person, new Date(person.nextAt));
  return change ? (quarterClock(nextTimeValue(change.at.toISOString())) ?? "") : "";
}

/** A clock time after `startMs`: the same day, or the next day when the clock is at or before the start. */
function endAfter(clock: string, startMs: number): string | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (!match || !Number.isFinite(startMs)) return null;
  const at = new Date(startMs);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at.getTime() <= startMs) at.setDate(at.getDate() + 1);
  return at.toISOString();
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

/**
 * A status set by hand, with the stamps the server will give it, so the bar shows it before the save returns.
 */
function handSet(
  person: Person,
  message: string,
  interruptibility: Interruptibility,
  startIso: string | null = null,
  note = "",
): Partial<Person> {
  const minutes = person.defaultDurationMinutes;
  const at = startIso ? new Date(startIso) : null;
  // The same round times the server stamps, so the bar does not jump when the save returns.
  const times = at
    ? { setAt: at, expiresAt: minutes ? new Date(at.getTime() + minutes * 60_000) : null }
    : handSetTimes(person, new Date(), minutes);
  return {
    message,
    interruptibility,
    statusSetAt: times.setAt.toISOString(),
    statusExpiresAt: times.expiresAt ? times.expiresAt.toISOString() : null,
    statusEndChosen: false,
    statusNote: note,
  };
}

function cleanNote(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE);
}

/** What the Note field next to this control says, so picking a preset keeps a note you typed. */
function noteBeside(target: HTMLElement): string {
  const field = target.closest("[data-side]")?.querySelector<HTMLInputElement>('[data-field="now-note"], [data-field="next-note"]');
  return field ? cleanNote(field.value) : "";
}

function writeNow(
  person: Person,
  messageField: HTMLInputElement | HTMLTextAreaElement,
  interruptibility: Interruptibility | null,
  timeField: HTMLInputElement | null = null,
  endField: HTMLInputElement | null = null,
  noteField: HTMLInputElement | null = null,
): void {
  const latest = latestPerson(person);
  const shown = displayedStatus(latest, new Date());
  const note = noteField ? cleanNote(noteField.value) : shown.note;
  const noteChanged = noteField !== null && note !== (noteField.dataset.saved ?? "");
  const message = messageField.value.replace(/\s+/g, " ").trim().slice(0, 140);
  const interrupt = interruptibility ?? shown.interruptibility;
  if (timeField) snapTimeField(timeField);
  if (endField) snapTimeField(endField);
  const snapped = timeField ? quarterClock(timeField.value) : null;
  const timeChanged = Boolean(timeField && snapped && snapped !== (timeField.dataset.saved ?? ""));
  const endClock = endField ? (quarterClock(endField.value) ?? "") : "";
  const endChanged = Boolean(endField && endClock !== (endField.dataset.saved ?? ""));
  // Only what the person changed is a status set by hand. The day may have moved on under an untouched editor.
  const touched = message !== (messageField.dataset.saved ?? "") || interrupt !== messageField.dataset.savedInterrupt;
  if (!timeChanged && !touched && !endChanged && !noteChanged) return;
  if (!timeChanged && !endChanged && message === shown.message.trim() && interrupt === shown.interruptibility) {
    if (!noteChanged) return;
    // Only the note changed on a status set by hand: the status and its times stay as they are.
    if (shown.source === "status") {
      if (noteField) noteField.dataset.saved = note;
      savePatch(latest.id, { statusNote: note }, { statusNote: note }, false);
      return;
    }
    // A note on a block or the default sets those words by hand, so the note has a status to go with.
  }
  // Clearing the words hands the bar back to the day.
  if (!message && shown.source !== "status") return;
  // Only the availability of a calendar event changed: the event takes it, and its words and times stay the calendar's.
  if (shown.source === "calendar" && shown.span && !timeChanged && !endChanged && !noteChanged && message === shown.message.trim()) {
    messageField.dataset.savedInterrupt = interrupt;
    setCalendarAvailability(latest, shown.span.id, interrupt);
    return;
  }
  const statusSetAt = timeChanged && snapped ? nowTimeToIso(snapped, shown.since?.toISOString() ?? null) : null;
  // A typed end stays with the status while its words change. Blank goes back to the timer and the next block.
  const keepEnd = shown.source === "status" && latest.statusEndChosen && latest.statusExpiresAt;
  let statusEndsAt: string | null | undefined;
  if (endChanged) statusEndsAt = endClock ? endAfter(endClock, Date.parse(statusSetAt ?? new Date().toISOString())) : null;
  else if (keepEnd) statusEndsAt = latest.statusExpiresAt;
  if (timeField && snapped) timeField.dataset.saved = snapped;
  if (endField) endField.dataset.saved = endClock;
  messageField.dataset.saved = message;
  messageField.dataset.savedInterrupt = interrupt;
  if (noteField) noteField.dataset.saved = note;
  savePatch(
    latest.id,
    {
      message,
      interruptibility: interrupt,
      statusNote: note,
      ...(statusSetAt ? { statusSetAt } : {}),
      ...(statusEndsAt !== undefined ? { statusEndsAt } : {}),
    },
    {
      ...handSet(latest, message, interrupt, statusSetAt, note),
      ...(statusEndsAt ? { statusExpiresAt: statusEndsAt, statusEndChosen: true } : {}),
    },
    false,
  );
}

function writeNext(
  person: Person,
  rawMessage: string,
  time: string,
  interruptibility: Interruptibility,
  closing: boolean,
  endField: HTMLInputElement | null = null,
  noteField: HTMLInputElement | null = null,
): void {
  const latest = latestPerson(person);
  const note = noteField ? cleanNote(noteField.value) : (latest.nextNote ?? "");
  const trimmed = rawMessage.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!trimmed) {
    if (latest.nextMessage) {
      savePatch(latest.id, { nextMessage: null }, { nextMessage: null, nextInterruptibility: null, nextAt: null, nextEndsAt: null, nextNote: "" }, false);
    }
    return;
  }
  const nextAt = timeInputToIso(time);
  if (!nextAt) {
    if (closing) showBanner("Choose a time for Next.");
    return;
  }
  if (endField) snapTimeField(endField);
  const endClock = endField ? (quarterClock(endField.value) ?? "") : "";
  const endChanged = Boolean(endField && endClock !== (endField.dataset.saved ?? ""));
  const sameTime = Boolean(latest.nextAt) && quarterClock(nextTimeValue(latest.nextAt)) === quarterClock(time);
  if (
    trimmed === (latest.nextMessage ?? "") &&
    interruptibility === latest.nextInterruptibility &&
    sameTime &&
    !endChanged &&
    note === (latest.nextNote ?? "")
  ) {
    return;
  }
  // A typed end goes with Next. An untouched end keeps following the day,
  // except on a Next filled in from the day, which keeps the end it showed so it covers its whole block.
  const nextEndsAt = (endChanged || latest.nextEndsAt || !latest.nextMessage) && endClock ? endAfter(endClock, Date.parse(nextAt)) : null;
  if (endField) endField.dataset.saved = endClock;
  if (noteField) noteField.dataset.saved = note;
  savePatch(
    latest.id,
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, nextEndsAt, nextNote: note },
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, nextEndsAt, nextNote: note },
    false,
  );
}

function persistStatusSides(person: Person, root: HTMLElement, closing: boolean): void {
  const nowRoot = root.querySelector<HTMLElement>('[data-side="now"]');
  const messageInput = nowRoot?.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-field="message"]');
  const nowTime = nowRoot?.querySelector<HTMLInputElement>('[data-field="now-time"]');
  const nowEnd = nowRoot?.querySelector<HTMLInputElement>('[data-field="now-end"]') ?? null;
  const nowNote = nowRoot?.querySelector<HTMLInputElement>('[data-field="now-note"]') ?? null;
  if (nowRoot && messageInput) writeNow(person, messageInput, selectedInterrupt(nowRoot, "choose-now-interrupt"), nowTime, nowEnd, nowNote);
  const nextRoot = root.querySelector<HTMLElement>('[data-side="next"]');
  const nextMessage = nextRoot?.querySelector<HTMLInputElement>('[data-field="next-message"]');
  if (nextRoot && nextMessage) {
    const nextTime = nextRoot.querySelector<HTMLInputElement>('[data-field="next-time"]');
    if (nextTime) snapTimeField(nextTime);
    const interrupt = selectedInterrupt(nextRoot, "choose-next-interrupt") ?? latestPerson(person).nextInterruptibility ?? person.interruptibility;
    const nextEnd = nextRoot.querySelector<HTMLInputElement>('[data-field="next-end"]');
    if (nextEnd) snapTimeField(nextEnd);
    const nextNote = nextRoot.querySelector<HTMLInputElement>('[data-field="next-note"]');
    // An untouched Next is left alone. Re-saving one that has already started would move it to tomorrow.
    const touched =
      nextMessage.value.replace(/\s+/g, " ").trim() !== (nextMessage.dataset.saved ?? "") ||
      interrupt !== nextMessage.dataset.savedInterrupt ||
      (nextTime ? (quarterClock(nextTime.value) ?? "") !== (nextTime.dataset.saved ?? "") : false) ||
      (nextEnd ? (quarterClock(nextEnd.value) ?? "") !== (nextEnd.dataset.saved ?? "") : false) ||
      (nextNote ? cleanNote(nextNote.value) !== (nextNote.dataset.saved ?? "") : false);
    if (!touched) return;
    writeNext(person, nextMessage.value, nextTime?.value ?? "", interrupt, closing, nextEnd, nextNote);
    nextMessage.dataset.saved = nextMessage.value.replace(/\s+/g, " ").trim();
    nextMessage.dataset.savedInterrupt = interrupt;
    if (nextTime) nextTime.dataset.saved = quarterClock(nextTime.value) ?? "";
  }
}

function persistPanel(person: Person, root: HTMLElement, closing: boolean): void {
  persistStatusSides(person, root, closing);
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
  if (root.dataset.editTarget === "later") persistLater(person, root, closing);
  else persistStatusSides(person, root, closing);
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
  const label = input.value.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!label) return;
  if (person.presets.length >= MAX_PRESETS) {
    showBanner(`Remove a preset first — ${MAX_PRESETS} is the limit.`);
    return;
  }
  input.dataset.adding = "1";
  const column = input.closest<HTMLElement>("[data-side]");
  const interruptibility =
    (column?.dataset.side === "next" ? selectedInterrupt(column, "choose-next-interrupt") : null) ??
    (column?.dataset.side === "now" ? selectedInterrupt(column, "choose-now-interrupt") : null) ??
    person.interruptibility;
  const presets = [...person.presets, { id: uid(), text: label, interruptibility }];
  input.value = "";
  savePatch(person.id, { presets }, { presets }, renderAfter);
}

function dismissAvailability(): void {
  if (!availabilityId) return;
  availabilityId = null;
  render();
}

function dismissPopup(): void {
  if (!statusEditId) return;
  persistDialogEdits(true);
  flushDebounce();
  const later = statusEditTarget === "later" ? laterTarget : null;
  const person = state?.people.find((item) => item.id === statusEditId);
  statusEditId = null;
  laterTarget = null;
  if (later && person) peekAt(person, later.at);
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
  dayTab = "today";
  dayOffset = 0;
  copyingKey = null;
  openFolds.clear();
  render();
}

function closeIfOutside(raw: Element): boolean {
  if (!state) return false;
  if (availabilityId) {
    if (raw.closest(".availability-menu")) return false;
    dismissAvailability();
    return true;
  }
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
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && target instanceof HTMLElement && target.dataset.presetGrip) {
    const personId = target.closest<HTMLElement>("[data-person]")?.dataset.person;
    const person = state.people.find((item) => item.id === personId);
    if (!person) return;
    event.preventDefault();
    const ids = person.presets.map((preset) => preset.id);
    const from = ids.indexOf(target.dataset.presetGrip);
    const to = from + (event.key === "ArrowUp" ? -1 : 1);
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to] ?? "", ids[from] ?? ""];
    const id = target.dataset.presetGrip;
    reorderPresets(person, ids);
    document.querySelector<HTMLElement>(`[data-preset-grip="${CSS.escape(id)}"]`)?.focus();
    return;
  }
  if (event.key !== "Escape") return;
  if (!statusEditId && !expandedId && !availabilityId) return;
  event.preventDefault();
  if (availabilityId) dismissAvailability();
  else if (statusEditId) dismissPopup();
  else dismissConfig();
}

function saveChosenStatus(person: Person, message: string, interruptibility: Interruptibility, note = ""): void {
  const trimmed = message.replace(/\s+/g, " ").trim().slice(0, 140);
  if (!trimmed) {
    showBanner(statusEditTarget === "next" ? "Type a Next status first." : "Type a status first.");
    return;
  }
  if (statusEditTarget === "next") {
    const time = document.querySelector<HTMLInputElement>('.status-edit [data-field="next-time"]')?.value ?? "";
    saveNextStatus(person, trimmed, interruptibility, time, note);
    return;
  }
  statusEditId = null;
  savePatch(person.id, { message: trimmed, interruptibility, statusNote: note }, handSet(person, trimmed, interruptibility, null, note));
  showBanner("Saved");
}

function saveNextStatus(person: Person, message: string, interruptibility: Interruptibility, time: string, note = ""): void {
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
  statusEditId = null;
  savePatch(
    person.id,
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, nextEndsAt: null, nextNote: note },
    { nextMessage: trimmed, nextInterruptibility: interruptibility, nextAt, nextEndsAt: null, nextNote: note },
  );
  showBanner("Saved");
}

function choiceFromChip(person: Person, target: HTMLElement): { message: string; interruptibility: Interruptibility } | null {
  const preset = target.dataset.preset ? person.presets.find((item) => item.id === target.dataset.preset) : undefined;
  const interruptibility = preset?.interruptibility ?? target.dataset.interrupt;
  if (interruptibility !== "available" && interruptibility !== "busy" && interruptibility !== "dnd") return null;
  const message = (preset?.text ?? target.dataset.message ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!message) return null;
  return { message, interruptibility };
}

function othersStatusPanel(person: Person, now: Date): string {
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(person.name)}" style="--accent:${safeColor(person.background.color)};--accent-ink:${prefersDarkInk(person.background.color) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="day-title">${esc(person.name)}</p>
      ${closeButton("collapse")}
    </div>
    <div class="status-fields" data-side="now">
      ${statusFields(person, "now", "apply-preset", false)}
    </div>
    <p class="hint">This browser hasn't chosen who it is, so it can set anyone's status. Choose who it is at the top of the page.</p>
    ${othersDayHtml(person, now)}
    ${overrideBackgroundHtml(person)}
  </div>`;
}

/** Someone else's bar: what they are doing and their day. Only they can change it. */
function readOnlyPanel(person: Person, now: Date): string {
  const display = displayedStatus(person, now);
  const ends = upcomingChange(person, now);
  const since = display.since && ends ? timeRange(display.since, ends.at, effectiveHour12()) : display.since ? formatSince(display.since.toISOString(), effectiveHour12()) : "";
  const accent = safeColor(person.background.color);
  return `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(person.name)}" style="--accent:${accent};--accent-ink:${prefersDarkInk(accent) ? "#1a1714" : "#fff"}">
    <div class="dialog-bar">
      <p class="day-title">${esc(person.name)}</p>
      ${closeButton("collapse")}
    </div>
    <h3 class="section-label">Now</h3>
    <p class="what">${esc(display.message || "No status")}</p>
    <p class="meta">${esc(INTERRUPT[display.interruptibility].label)}${since ? ` · ${esc(since)}` : ""}</p>
    ${othersDayHtml(person, now)}
    ${overrideBackgroundHtml(person)}
  </div>`;
}

function overrideBackgroundHtml(person: Person): string {
  const background = shownBackground(person);
  const viewer = state?.people.find((item) => item.id === session.personId);
  return `<h3 class="section-label">On your board</h3>
    <p class="hint">Only you see this. ${esc(person.name)}'s own background stays what they chose.</p>
    ${backgroundControls(background, "override", { google: Boolean(viewer?.hasPhotos), picking: pickerOverrideFor === person.id })}
    ${viewerBackgrounds[person.id] ? `<div class="actions"><button class="btn ghost" type="button" data-action="override-clear">Use their background</button></div>` : ""}`;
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
    ${photoNow(background)}
    <div class="actions">
      <label class="btn ghost file">${background.image ? "Change photo" : "Use a photo"}<input data-field="${photoField}" type="file" accept="image/*"></label>
      ${options.google ? `<button class="btn ghost" type="button" data-action="${pickAction}">Google Photos</button>` : ""}
      ${options.picking ? `<button class="btn ghost" type="button" data-action="cancel-photo">Cancel pick</button>` : ""}
      ${background.image ? `<button class="btn ghost" type="button" data-action="${removeAction}">Remove photo</button>` : ""}
    </div>`;
}

function photoNow(background: Background): string {
  if (!background.image) return "";
  const image = paintableImage(background.image);
  const name = background.imageName ? esc(background.imageName) : "Photo (file name not saved)";
  return `<div class="photo-now">
      ${image ? `<span class="photo-thumb" style="background-image:url('${image}')" aria-hidden="true"></span>` : ""}
      <span class="photo-name">${name}</span>
    </div>`;
}

function presetsHtml(person: Person): string {
  if (editingPresets) {
    return `<div class="row-head"><h3>Presets</h3><button class="btn ghost" type="button" data-action="done-presets">Done</button></div>
      <p class="hint">Drag ≡ to reorder. Tap a preset to change its words.</p>
      <ol class="preset-list">${person.presets.map((preset) => presetRow(preset)).join("")}</ol>
      <div class="chips">${presetAdder()}</div>`;
  }
  const shown = displayedStatus(person, new Date());
  return `<div class="row-head"><h3>Presets</h3><button class="btn ghost" type="button" data-action="edit-presets">Edit</button></div>
    <div class="chips">
      ${person.presets
        .map((preset) => {
          const active = preset.id === selectedPresetId(person.presets, shown);
          return `<button class="chip${active ? " active" : ""}" type="button" data-action="apply-preset" data-preset="${esc(preset.id)}">${esc(preset.text)}</button>`;
        })
        .join("")}
      ${presetAdder()}
    </div>`;
}

/**
 * One preset in the editor: [≡  › STATUS — At my desk  (icons)  🗑].
 * On a phone the header keeps only the chosen availability icon; opening the row shows all three.
 */
function presetRow(preset: Person["presets"][number]): string {
  const id = esc(preset.id);
  const open = openPresetId === preset.id;
  const pick = (key: Interruptibility, withLabel: boolean) =>
    `<button class="${withLabel ? "pick" : "avail-icon"}" type="button" data-action="preset-interrupt" data-preset="${id}" data-value="${key}" aria-pressed="${preset.interruptibility === key ? "true" : "false"}" aria-label="${esc(preset.text)}: ${esc(INTERRUPT[key].label)}">${icon(key)}${withLabel ? `<span>${esc(INTERRUPT[key].label)}</span>` : ""}</button>`;
  return `<li class="preset-row${open ? " open" : ""}" data-preset-id="${id}">
      <div class="preset-head">
        <button class="grip" type="button" data-preset-grip="${id}" aria-label="Drag ${esc(preset.text)} to reorder. Arrow keys move it."><i></i><i></i><i></i></button>
        <button class="preset-toggle" type="button" data-action="toggle-preset" data-preset="${id}" aria-expanded="${open ? "true" : "false"}">
          <span class="chev" aria-hidden="true">›</span>
          <span class="preset-kicker">Status</span>
          <span class="preset-name">${esc(preset.text)}</span>
        </button>
        <span class="preset-avail">${INTERRUPT_ORDER.map((key) => pick(key, false)).join("")}</span>
        <span class="preset-avail-one" aria-hidden="true">${icon(preset.interruptibility)}</span>
        <button class="icon-btn" type="button" data-action="remove-preset" data-preset="${id}" aria-label="Delete ${esc(preset.text)}">${trashIcon()}</button>
      </div>
      ${
        open
          ? `<div class="preset-body">
        <label class="field">Status <input data-field="preset-text" data-preset="${id}" type="text" maxlength="140" value="${esc(preset.text)}"></label>
        <div class="picks" role="group" aria-label="Availability">${INTERRUPT_ORDER.map((key) => pick(key, true)).join("")}</div>
      </div>`
          : ""
      }
    </li>`;
}

function trashIcon(): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.8h5V7M7 7l.9 12.2h8.2L17 7M10.3 10.5v5.5M13.7 10.5v5.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

/** Saves presets in the order given by ids, leaving out any id that no longer exists. */
function reorderPresets(person: Person, ids: string[]): void {
  const byId = new Map(person.presets.map((preset) => [preset.id, preset]));
  const presets = ids.map((id) => byId.get(id)).filter((preset): preset is Person["presets"][number] => Boolean(preset));
  if (presets.length !== person.presets.length) return;
  if (presets.every((preset, index) => preset.id === person.presets[index]?.id)) return;
  savePatch(person.id, { presets }, { presets });
}

function foldOpen(key: string): string {
  return `data-fold="${key}"${openFolds.has(key) ? " open" : ""}`;
}

/** The person's own day: today as it will play, and the two routines behind it. */
function dayHtml(person: Person, now: Date, hour12: boolean): string {
  const dated = dayTab === "today";
  const day = shownDay(now);
  // The first tab flips through the days: ‹ Today ›, ‹ Tomorrow ›, ‹ Fri 11 ›.
  const flip = `<div class="day-flip${dated ? " on" : ""}">
      <button type="button" class="day-step" data-action="day-shift" data-value="-1" aria-label="Previous day" ${dayOffset <= 0 ? "disabled" : ""}>‹</button>
      <button type="button" data-action="day-tab" data-value="today" aria-pressed="${dated ? "true" : "false"}">${esc(dayShortName(dayOffset, day))}</button>
      <button type="button" class="day-step" data-action="day-shift" data-value="1" aria-label="Next day" ${dayOffset >= MAX_DAY_OFFSET ? "disabled" : ""}>›</button>
    </div>`;
  const tabs = DAY_LISTS.filter(([key]) => key !== "today")
    .map(
      ([key, label]) =>
        `<button type="button" data-action="day-tab" data-value="${key}" aria-pressed="${dayTab === key ? "true" : "false"}">${label}</button>`,
    )
    .join("");
  const routine = routineFor(day) === "weekend" ? "weekend" : "weekday";
  return `<div class="mini-picks" role="group" aria-label="Which day">${flip}${tabs}</div>
    <div class="day-head">
      <h3>${dated ? esc(dayHeading(dayOffset)) : dayTab === "weekday" ? "Every weekday" : "Every weekend day"}</h3>
      <p class="day-title">${esc(dated ? dayLabel(day) : dayTab === "weekday" ? "Monday to Friday" : "Saturday and Sunday")}</p>
    </div>
    <p class="note">${
      dated
        ? `${dayOffset === 0 ? "Today" : "This day"} plays your ${routine} blocks, blocks you add for this date only, and your calendar. The gaps show your default status.`
        : "These blocks repeat. The gaps show your default status."
    }</p>
    ${planHtml(person, dayTab === "today" ? dayPlan(person, day) : routinePlan(person.routines[dayTab]), hour12, dayTab, now)}
    ${addForm(person, now)}`;
}

/** The date the first tab is showing, at this time of day. */
function shownDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, now.getHours(), now.getMinutes());
}

function dayHeading(offset: number): string {
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  return "Planned day";
}

/** Short enough for a third of a phone's width. */
function dayShortName(offset: number, day: Date): string {
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  return day.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
}

/** Someone else's day. The same list, with nothing to edit. */
function othersDayHtml(person: Person, now: Date): string {
  return `<div class="day-head">
      <h3>Today</h3>
      <p class="day-title">${esc(dayLabel(now))}</p>
    </div>
    ${planHtml(person, dayPlan(person, now), effectiveHour12(), null, now)}`;
}

/** `list` is the tab being edited. Null draws the read-only list. */
function planHtml(person: Person, rows: DayRow[], hour12: boolean, list: DayList | null, now: Date): string {
  if (!rows.some((row) => row.kind !== "open")) {
    return `<p class="empty">${list ? "Nothing here yet. Add a block below." : "Nothing planned today."}</p>`;
  }
  // A status set by hand covers the plan, so no row is "now" until it ends.
  const showNow = list !== "weekday" && list !== "weekend" && (list === null || dayOffset === 0) && displayedStatus(person, now).source !== "status";
  const overlap = list !== null && rows.some((row) => row.kind === "block" && row.overlaps);
  const editable = list !== null;
  return `<div class="agenda${editable ? " editable" : ""}" role="table" aria-label="${list ? "Blocks" : "Today"}">
      <div class="agenda-row agenda-head" role="row">
        <span role="columnheader">Time</span><span role="columnheader">Block</span><span role="columnheader">Status</span>${editable ? `<span role="columnheader" aria-label="Edit"></span>` : ""}
      </div>
      ${rows
        .map((row) => {
          if (row.kind === "allday") {
            return agendaRow({ start: "All day", end: "", title: row.title, pills: `<span class="pill calendar">Calendar</span>`, interrupt: null, editable });
          }
          if (row.kind === "open") {
            const now = showNow && row.now;
            return agendaRow({
              cls: `open${now ? " is-now" : ""}`,
              start: formatMinutes(row.startMin, hour12),
              end: formatMinutes(row.endMin, hour12),
              title: person.defaultMessage.trim() || "Open",
              pills: now ? `<span class="pill now">Now</span>` : "",
              interrupt: person.defaultInterruptibility,
              editable,
            });
          }
          return blockRow(person, row, hour12, list, showNow && row.now);
        })
        .join("")}
    </div>
    ${overlap ? `<p class="note">Where blocks overlap, the one that started later shows. The earlier one comes back if it is still running.</p>` : ""}`;
}

/** One table row: time, block, availability, and an Edit button when the list can be edited. */
function agendaRow(row: {
  cls?: string;
  start: string;
  end: string;
  title: string;
  note?: string;
  pills: string;
  interrupt: Interruptibility | null;
  editable: boolean;
  action?: string;
}): string {
  return `<div class="agenda-row${row.cls ? ` ${row.cls}` : ""}" role="row">
      <span class="when" role="cell"><span>${esc(row.start)}</span>${row.end ? `<span class="until">${esc(row.end)}</span>` : ""}</span>
      <span class="what-cell" role="cell"><span class="what">${esc(row.title)}</span>${row.note ? `<span class="what-note">${esc(row.note)}</span>` : ""}${row.pills ? `<span class="pills">${row.pills}</span>` : ""}</span>
      <span class="avail" role="cell">${row.interrupt ? `${icon(row.interrupt)}<span>${esc(INTERRUPT[row.interrupt].short)}</span>` : ""}</span>
      ${row.editable ? `<span class="act" role="cell">${row.action ?? ""}</span>` : ""}
    </div>`;
}

type BlockRow = Extract<DayRow, { kind: "block" }>;

function blockRow(person: Person, row: BlockRow, hour12: boolean, list: DayList | null, now: boolean): string {
  const span = row.span;
  const dated = list === null || list === "today";
  // The list this block is kept in, which is where it is edited.
  const home: DayList | null =
    span.kind === "calendar" ? null : span.kind === "today" ? "today" : dated ? routineFor(new Date(span.startMs)) : list;
  if (list && home === list && !row.carried && editingEventId === span.id) return editRow(person, span.id, home);
  if (list === "today" && span.kind === "calendar" && editingEventId === span.id) return calendarEditRow(span);
  const changed = span.kind === "today" && person.events.some((item) => item.id === span.id && item.replaces);
  const pills = [
    now ? `<span class="pill now">Now</span>` : "",
    row.carried ? `<span class="pill">From yesterday</span>` : "",
    row.nextDay ? `<span class="pill">Ends next day</span>` : "",
    span.kind === "calendar" ? `<span class="pill calendar">Calendar</span>` : "",
    list === "today" && span.kind === "routine" ? `<span class="pill">${home === "weekend" ? "Weekends" : "Weekdays"}</span>` : "",
    list === "today" && span.kind === "today"
      ? `<span class="pill">${changed ? (dayOffset === 0 ? "Changed today" : "Changed this day") : dayOffset === 0 ? "Today only" : "This day only"}</span>`
      : "",
    list && row.overlaps ? `<span class="pill overlap">Overlaps</span>` : "",
  ].join("");
  const key = `${span.id}@${span.startMs}`;
  const edit =
    list && home && !row.carried
      ? `<button class="btn ghost" type="button" data-action="edit-event" data-event="${esc(span.id)}" data-list="${home}" aria-label="Edit ${esc(span.title)}">Edit</button>`
      : list === "today" && span.kind === "calendar"
        ? `<button class="btn ghost" type="button" data-action="edit-event" data-event="${esc(span.id)}" data-list="today" aria-label="Change availability for ${esc(span.title)}">Edit</button>`
        : "";
  const copy =
    list && !row.carried
      ? `<button class="btn ghost" type="button" data-action="copy-menu" data-key="${esc(key)}" aria-expanded="${copyingKey === key ? "true" : "false"}" aria-label="Copy ${esc(span.title)}">Copy</button>`
      : "";
  const menu = list && copyingKey === key ? copyMenu(row, list) : "";
  return agendaRow({
    cls: now ? "is-now" : "",
    start: formatMinutes(row.startClock, hour12),
    end: formatMinutes(row.endClock, hour12),
    title: span.title,
    note: span.note,
    pills,
    interrupt: span.interruptibility,
    editable: list !== null,
    action: `${edit}${copy}`,
  }) + menu;
}

/**
 * "Copy to" for one block: another day, the same day next week, or a routine.
 * From a routine tab the choices are today, tomorrow, and the other routine.
 */
function copyMenu(row: BlockRow, list: DayList): string {
  const span = row.span;
  const data = `data-title="${esc(span.title)}" data-note="${esc(span.note)}" data-start="${minutesToHm(row.startClock)}" data-end="${minutesToHm(row.endClock)}" data-interrupt="${span.interruptibility}"`;
  const dated = list === "today";
  const from = dated ? new Date(span.startMs) : new Date();
  const shift = (days: number) => localYmd(new Date(from.getFullYear(), from.getMonth(), from.getDate() + days));
  const choices: Array<[string, string]> = dated
    ? [
        [`date:${shift(1)}`, dayOffset === 0 ? "Tomorrow" : "Next day"],
        [`date:${shift(7)}`, "Same day next week"],
        ["weekday", "Weekdays"],
        ["weekend", "Weekend days"],
      ]
    : [
        [`date:${shift(0)}`, "Today"],
        [`date:${shift(1)}`, "Tomorrow"],
        list === "weekday" ? ["weekend", "Weekend days"] : ["weekday", "Weekdays"],
      ];
  return `<div class="agenda-row copy-menu" role="row"><div role="cell">
      <p class="hint">Copy “${esc(span.title)}” to</p>
      <div class="actions">
        ${choices.map(([to, label]) => `<button class="btn ghost" type="button" data-action="copy-block" data-to="${esc(to)}" ${data}>${esc(label)}</button>`).join("")}
        <button class="btn ghost" type="button" data-action="copy-menu" data-key="">Cancel</button>
      </div>
    </div></div>`;
}

/** The row being edited: presets or your own words, times, availability, then Done, Use as status, and Delete. */
function editRow(person: Person, id: string, list: DayList): string {
  const event = list === "today" ? person.events.find((item) => item.id === id && item.source === "manual") : undefined;
  const block = list !== "today" ? person.routines[list].find((item) => item.id === id) : undefined;
  const title = event?.title ?? block?.text ?? "";
  const start = event?.startTime ?? block?.startTime ?? "09:00";
  const end = event?.endTime ?? block?.endTime ?? "10:00";
  const interruptibility = event?.interruptibility ?? block?.interruptibility ?? "busy";
  const note = event?.note ?? block?.note ?? "";
  const chips = presetChoices(person, "fill-block", { message: title, interruptibility });
  return `<div class="agenda-row editing" role="row"><form class="stack" role="cell" data-edit-event="${esc(id)}" data-list="${list}">
    ${chips ? `<div class="chips">${chips}</div>` : ""}
    ${blockFields(title, start, end, interruptibility, note)}
    <div class="actions">
      <button class="btn" type="submit">Done</button>
      ${list === "today" && dayOffset === 0 ? `<button class="btn ghost" type="button" data-action="use-event" data-message="${esc(title)}" data-note="${esc(note)}" data-interrupt="${interruptibility}">Use as status</button>` : ""}
      <button class="btn ghost" type="button" data-action="delete-event" data-event="${esc(id)}" data-list="${list}">Delete</button>
    </div>
  </form></div>`;
}

function blockFields(title: string, start: string, end: string, interruptibility: Interruptibility, note: string): string {
  return `<input name="title" type="text" maxlength="140" value="${esc(title)}" placeholder="What's happening" autocomplete="off" aria-label="What's happening">
    <label class="field">Note
      <input name="note" type="text" maxlength="${MAX_NOTE}" value="${esc(note)}" placeholder="Optional. Shown at the bottom of your bar" autocomplete="off">
    </label>
    <div class="times">
      <label class="field">Starts <input name="start" data-field="block-time" type="time" step="900" value="${esc(quarterClock(start) ?? start)}" required></label>
      <label class="field">Ends <input name="end" data-field="block-time" type="time" step="900" value="${esc(quarterClock(end) ?? end)}" required></label>
    </div>
    <select name="interrupt" aria-label="Availability">${INTERRUPT_ORDER.map(
      (key) => `<option value="${key}"${key === interruptibility ? " selected" : ""}>${esc(INTERRUPT[key].label)}</option>`,
    ).join("")}</select>`;
}

/** One form for all three lists. A preset fills it in. */
function addForm(person: Person, now: Date): string {
  // Today starts an hour from now. Another day starts in the morning.
  let startMin = dayOffset === 0 ? Math.min(22, now.getHours() + 1) * 60 : 9 * 60;
  if (dayTab !== "today") {
    // Start where the routine's last block ends, so a day can be built top to bottom.
    startMin = 9 * 60;
    let last = -1;
    for (const block of person.routines[dayTab]) {
      const blockStart = parseHm(block.startTime) ?? 0;
      const blockEnd = parseHm(block.endTime) ?? 0;
      if (blockEnd > blockStart && blockEnd > last) last = blockEnd;
    }
    if (last >= 0) startMin = last;
  }
  const day = shownDay(now);
  const label =
    dayTab === "today"
      ? dayOffset === 0
        ? "today"
        : dayOffset === 1
          ? "tomorrow"
          : day.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })
      : dayTab === "weekday"
        ? "weekdays"
        : "weekends";
  const chips = presetChoices(person, "fill-block", null);
  return `<form class="add-form" data-add-event data-list="${dayTab}" data-date="${dayTab === "today" ? localYmd(day) : ""}">
    <h3 class="section-label">Add a block to ${esc(label)}</h3>
    ${chips ? `<div class="chips">${chips}</div>` : ""}
    ${blockFields("", minutesToHm(startMin), minutesToHm((startMin + 60) % (24 * 60)), "busy", "")}
    <button class="btn" type="submit">Add to ${label}</button>
    <p class="hint">An end time before the start runs into the next day.</p>
  </form>`;
}

function calendarHtml(person: Person, hour12: boolean): string {
  const loaded = person.calendarLoadedAt ? ` Last loaded ${formatStamp(person.calendarLoadedAt, hour12)}.` : "";
  const google = person.hasCalendar
    ? `<p class="note">Signed in as ${esc(person.googleEmail || "this Google account")}. Calendar items load when you open the page or tap Refresh.</p>
       <button class="btn" type="button" data-action="refresh-calendar">Refresh calendar</button>`
    : session.oauthConfigured
      ? `<p class="note">Sign in with Google for this person to load their calendar.</p>`
      : "";
  const priority = (["calendar", "blocks"] as const)
    .map(
      (key) =>
        `<button type="button" data-action="set-priority" data-value="${key}" aria-pressed="${person.calendarPriority === key ? "true" : "false"}">${key === "calendar" ? "Calendar wins" : "My blocks win"}</button>`,
    )
    .join("");
  return `<div class="stack">
    <h3 class="section-label">When a calendar event and one of my blocks overlap</h3>
    <div class="mini-picks two" role="group" aria-label="Which one shows">${priority}</div>
    <p class="hint">The other one still shows wherever the winner has a gap. All-day calendar items are listed on the day but never take over the bar.</p>
    ${google}
    <p class="note">Without Google sign-in, you can paste a secret iCal address. It is stored on the server, not in the app source.</p>
    ${person.calendarConnected ? `<p class="note">A link is saved.${esc(loaded)}</p>` : ""}
    ${person.calendarError ? `<p class="warn">${esc(person.calendarError)}</p>` : ""}
    <input name="calendarUrl" type="url" inputmode="url" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="https://calendar.google.com/calendar/ical/…">
    <div class="actions">
      <button class="btn" type="button" data-action="save-calendar">Load calendar</button>
      ${person.calendarConnected ? `<button class="btn ghost" type="button" data-action="refresh-calendar">Refresh</button>` : ""}
      ${person.calendarConnected ? `<button class="btn ghost" type="button" data-action="disconnect-calendar">Remove link</button>` : ""}
    </div>
  </div>`;
}

function onClick(event: MouseEvent): void {
  const raw = event.target instanceof Element ? event.target : null;
  const target = raw?.closest<HTMLElement>("[data-action]") ?? null;
  if (suppressClick) {
    suppressClick = false;
    const action = target?.dataset.action;
    const popupKeep = action === "apply-preset" || action === "close-status-edit" || action === "use-status-choice" || action === "save-status-edit" || action === "start-add-preset" || action === "choose-now-interrupt" || action === "choose-next-interrupt" || action === "clear-next";
    if (!popupKeep) {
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
  if (editingOrder && (action === "toggle" || action === "quick-now" || action === "quick-next" || action === "availability-menu" || action === "collapse")) return;
  if (action === "refresh-board") {
    void refreshFromServer();
    return;
  }
  if (action === "sign-out") {
    void api("/api/auth/logout", { method: "POST" }).then(() => boot());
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
    availabilityId = null;
    expandedId = person.id;
    editingPresets = false;
    editingEventId = null;
    dayTab = "today";
    dayOffset = 0;
    openFolds.clear();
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
  if (action === "choose-edit-interrupt" || action === "choose-next-interrupt" || action === "choose-now-interrupt" || action === "choose-later-interrupt") {
    const group = target.closest(".picks");
    group?.querySelectorAll<HTMLElement>(`[data-action="${action}"]`).forEach((button) => {
      const on = button === target;
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.setAttribute("aria-checked", on ? "true" : "false");
    });
    persistDialogEdits(false);
    return;
  }
  if (action === "start-add-preset") {
    const box = target.closest(".preset-adder")?.querySelector<HTMLElement>(".new-preset");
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
    saveChosenStatus(person, choice.message, choice.interruptibility, noteBeside(target));
    return;
  }
  if (action === "clear-next") {
    statusEditId = null;
    savePatch(person.id, { nextMessage: null }, { nextMessage: null, nextInterruptibility: null, nextAt: null, nextEndsAt: null, nextNote: "" });
    showBanner("Saved");
    return;
  }
  if (action === "peek-reset") {
    const offset = peek.get(person.id) ?? 0;
    peek.delete(person.id);
    slideFrom = offset !== 0 ? { id: person.id, dir: offset > 0 ? -1 : 1 } : null;
    render();
    slideFrom = null;
    return;
  }
  if (action === "edit-later") {
    if (!canSetStatus(person)) return;
    const at = Number(target.dataset.at);
    const segment = timeline(person, new Date()).segments.find((item) => item.start.getTime() === at);
    if (segment) openLaterEdit(person, segment);
    return;
  }
  if (action === "fill-later") {
    const choice = choiceFromChip(person, target);
    const form = target.closest("form");
    const title = form?.querySelector<HTMLInputElement>('input[name="title"]');
    if (!choice || !form || !title) return;
    title.value = choice.message;
    form.querySelectorAll<HTMLElement>('[data-action="choose-later-interrupt"]').forEach((button) => {
      const on = button.dataset.value === choice.interruptibility;
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.setAttribute("aria-checked", on ? "true" : "false");
    });
    form.querySelectorAll(".chip").forEach((chip) => chip.classList.toggle("active", chip === target));
    persistDialogEdits(false);
    return;
  }
  if (action === "calendar-availability") {
    const id = target.closest<HTMLElement>("[data-event]")?.dataset.event;
    const value = target.dataset.value;
    if (!id || (value !== "available" && value !== "busy" && value !== "dnd")) return;
    setCalendarAvailability(person, id, value);
    return;
  }
  if (action === "close-edit") {
    editingEventId = null;
    render();
    return;
  }
  if (action === "quick-now" || action === "quick-next") {
    if (!canSetStatus(person)) return;
    openQuickSet(person.id, action === "quick-next" ? "next" : "now");
    return;
  }
  if (action === "availability-menu") {
    if (!canSetStatus(person)) return;
    persistDialogEdits(true);
    flushDebounce();
    statusEditId = null;
    expandedId = null;
    availabilityId = person.id;
    render();
    return;
  }
  if (action === "close-availability") {
    dismissAvailability();
    return;
  }
  if (action === "set-availability") {
    if (!canSetStatus(person)) return;
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    const display = displayedStatus(person, new Date());
    const message = display.message.trim();
    if (!message) {
      showBanner("Set a status first.");
      return;
    }
    availabilityId = null;
    // A calendar event keeps its words and times, and takes the new availability itself.
    if (display.source === "calendar" && display.span) {
      setCalendarAvailability(person, display.span.id, value);
      return;
    }
    // A typed end stays with the status when only its availability changes.
    const keepEnd = display.source === "status" && person.statusEndChosen && person.statusExpiresAt;
    savePatch(
      person.id,
      { message, interruptibility: value, statusNote: display.note, ...(keepEnd ? { statusEndsAt: person.statusExpiresAt } : {}) },
      { ...handSet(person, message, value, null, display.note), ...(keepEnd ? { statusExpiresAt: person.statusExpiresAt, statusEndChosen: true } : {}) },
    );
    return;
  }
  if (action === "default-interrupt") {
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    savePatch(person.id, { defaultInterruptibility: value }, { defaultInterruptibility: value });
    return;
  }
  if (action === "apply-preset") {
    if (!canSetStatus(person)) return;
    const choice = choiceFromChip(person, target);
    if (!choice) return;
    statusEditId = null;
    const note = noteBeside(target);
    savePatch(person.id, { ...choice, statusNote: note }, handSet(person, choice.message, choice.interruptibility, null, note));
    return;
  }
  if (action === "toggle-preset") {
    flushDebounce();
    openPresetId = openPresetId === target.dataset.preset ? null : (target.dataset.preset ?? null);
    render();
    return;
  }
  if (action === "edit-presets") {
    editingPresets = true;
    openPresetId = null;
    render();
    return;
  }
  if (action === "done-presets") {
    flushDebounce();
    editingPresets = false;
    openPresetId = null;
    render();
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
    setOverride(person.id, { color, image: null });
    return;
  }
  if (action === "override-remove-photo") {
    const background = shownBackground(person);
    setOverride(person.id, { color: background.color, image: null });
    return;
  }
  if (action === "override-clear") {
    setOverride(person.id, null);
    return;
  }
  if (action === "swatch") {
    const color = target.dataset.color;
    if (!color) return;
    const background = { color, image: null };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "remove-photo") {
    const background = { color: person.background.color, image: null };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "copy-menu") {
    copyingKey = target.dataset.key || null;
    if (copyingKey) editingEventId = null;
    render();
    return;
  }
  if (action === "copy-block") {
    copyBlock(person, target);
    return;
  }
  if (action === "day-shift") {
    persistDialogEdits(false);
    persistPendingCreates();
    dayTab = "today";
    dayOffset = Math.min(MAX_DAY_OFFSET, Math.max(0, dayOffset + Number(target.dataset.value ?? 0)));
    editingEventId = null;
    copyingKey = null;
    render();
    return;
  }
  if (action === "day-tab") {
    persistDialogEdits(false);
    persistPendingCreates();
    dayTab = dayListOf(target.dataset.value);
    editingEventId = null;
    copyingKey = null;
    render();
    return;
  }
  if (action === "set-priority") {
    const calendarPriority = target.dataset.value === "blocks" ? "blocks" : "calendar";
    savePatch(person.id, { calendarPriority }, { calendarPriority });
    return;
  }
  if (action === "fill-block") {
    const choice = choiceFromChip(person, target);
    const form = target.closest("form");
    const title = form?.querySelector<HTMLInputElement>('input[name="title"]');
    const select = form?.querySelector<HTMLSelectElement>('select[name="interrupt"]');
    if (!choice || !title || !select) return;
    title.value = choice.message;
    select.value = choice.interruptibility;
    form?.querySelectorAll(".chip").forEach((chip) => chip.classList.toggle("active", chip === target));
    // A block being edited saves as it changes, the same as typing.
    if (form instanceof HTMLFormElement && form.dataset.editEvent) commitEventForm(form, "live");
    return;
  }
  if (action === "delete-event") {
    const list = dayListOf(target.dataset.list);
    if (editingEventId === target.dataset.event) editingEventId = null;
    if (list === "today") {
      const events = nonGoogle(person).filter((item) => item.id !== target.dataset.event);
      savePatch(person.id, { events }, { events: mergeGoogle(person, events) });
      return;
    }
    const routines = { ...person.routines, [list]: person.routines[list].filter((item) => item.id !== target.dataset.event) };
    savePatch(person.id, { routines }, { routines });
    return;
  }
  if (action === "edit-event") {
    persistDialogEdits(false);
    dayTab = dayListOf(target.dataset.list);
    editingEventId = target.dataset.event ?? null;
    render();
    return;
  }
  if (action === "use-event") {
    const choice = choiceFromChip(person, target);
    if (!choice) return;
    const note = cleanNote(target.dataset.note ?? "");
    savePatch(person.id, { ...choice, statusNote: note }, handSet(person, choice.message, choice.interruptibility, null, note));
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
    field === "next-end" ||
    field === "now-end" ||
    field === "now-note" ||
    field === "next-note" ||
    field === "edit-text" ||
    field === "edit-time" ||
    target.closest("form[data-edit-event]")
  ) {
    debounce(`live:${personId}`, 350, () => persistDialogEdits(false));
    return;
  }
  if (field === "preset-text") {
    const presetId = target.dataset.preset;
    const person = state.people.find((item) => item.id === personId);
    if (!person || !presetId) return;
    const text = target.value.replace(/\s+/g, " ").trim().slice(0, 140);
    if (!text) return;
    const presets = person.presets.map((preset) => {
      if (preset.id !== presetId) return preset;
      return { ...preset, text };
    });
    patchLocal(personId, { presets });
    debounce(`presets:${personId}`, 400, () => {
      const latest = state?.people.find((item) => item.id === personId)?.presets;
      if (latest) savePatch(personId, { presets: latest }, undefined, false);
    });
  }
  if (field === "color" && target instanceof HTMLInputElement) {
    const color = target.value;
    const background = { color, image: null };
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
  if (field === "override-color" && target instanceof HTMLInputElement) {
    const current = state.people.find((person) => person.id === personId);
    if (!current) return;
    const background: Background = { color: target.value, image: null };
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
}

function onChange(event: Event): void {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.dataset.field === "dev-person") {
    persistDialogEdits(true);
    flushDebounce();
    expandedId = null;
    statusEditId = null;
    availabilityId = null;
    peek.clear();
    void api("/api/auth/dev", { method: "POST", body: JSON.stringify({ personId: target.value }) }).then(() => boot());
    return;
  }
  if (target instanceof HTMLSelectElement && target.closest("form[data-edit-event]")) {
    persistDialogEdits(false);
    return;
  }
  if (!(target instanceof HTMLInputElement) || !state) return;
  if (target.dataset.field === "new-preset-label") {
    addPresetFromInput(target);
    return;
  }
  if (target.dataset.field === "block-time") {
    snapTimeField(target);
    return;
  }
  if (["next-time", "now-time", "next-end", "now-end", "edit-time"].includes(target.dataset.field ?? "")) {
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
  if (target.dataset.field === "share") {
    const person = state.people.find((item) => item.id === personId);
    const other = target.dataset.share;
    if (!person || !other) return;
    const hiddenFrom = target.checked ? person.hiddenFrom.filter((id) => id !== other) : [...person.hiddenFrom.filter((id) => id !== other), other];
    savePatch(person.id, { hiddenFrom }, { hiddenFrom });
    return;
  }
  if (target.dataset.field === "show-next") {
    savePatch(personId, { showNext: target.checked }, { showNext: target.checked });
    return;
  }
  if (target.dataset.field === "photo" || target.dataset.field === "override-photo") {
    const file = target.files?.[0];
    target.value = "";
    if (!file) return;
    const override = target.dataset.field === "override-photo";
    showBanner("Saving photo…");
    void compressImage(file)
      .then((image) => {
        const person = state?.people.find((item) => item.id === personId);
        const color = (override && person ? shownBackground(person).color : person?.background.color) ?? "#3ea2b1";
        const background = { color, image, imageName: file.name };
        if (override) setOverride(personId, background);
        else savePatch(personId, { background }, { background });
        showBanner("Photo saved.");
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
  if (form.dataset.later !== undefined) {
    dismissPopup();
    return;
  }
  commitEventForm(form, "submit");
}

function commitEventForm(form: HTMLFormElement, mode: "submit" | "live" | "close"): void {
  if (!state) return;
  const personId = form.closest<HTMLElement>("[data-person]")?.dataset.person;
  const person = state.people.find((item) => item.id === personId);
  if (!person) return;
  const list = dayListOf(form.dataset.list);
  const data = new FormData(form);
  const title = String(data.get("title") || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!title) {
    if (mode === "submit") showBanner("A block needs words.");
    return;
  }
  const interruptRaw = String(data.get("interrupt") || "");
  const interruptibility: Interruptibility = interruptRaw === "available" || interruptRaw === "dnd" ? interruptRaw : "busy";
  const note = String(data.get("note") || "").replace(/\s+/g, " ").trim().slice(0, MAX_NOTE);
  const start = quarterClock(String(data.get("start") || "")) ?? "";
  const end = quarterClock(String(data.get("end") || "")) ?? "";
  if (parseHm(start) === null || parseHm(end) === null || start === end) {
    if (mode !== "live") showBanner("A block needs a start time and a different end time.");
    return;
  }
  const existingId = form.dataset.editEvent;
  if (mode === "live" && !existingId) return;
  // Edits already saved while typing, so Done may have nothing new to send. It still closes the editor.
  const closeUnchanged = (): void => {
    if (mode !== "submit" || !existingId) return;
    editingEventId = null;
    render();
  };
  if (list === "today") {
    // Blocks for one date are done once that date has passed. Yesterday's may still be running past midnight.
    const now = new Date();
    const yesterday = localYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    let events = nonGoogle(person).filter((item) => item.date !== null && item.date >= yesterday);
    const existing = existingId ? events.find((item) => item.id === existingId) : undefined;
    if (existingId && !existing) return;
    if (existing) {
      if (
        existing.title === title &&
        existing.startTime === start &&
        existing.endTime === end &&
        existing.interruptibility === interruptibility &&
        (existing.note ?? "") === note
      ) {
        closeUnchanged();
        return;
      }
      events = events.map((item) =>
        item.id === existing.id ? withNote({ ...item, title, startTime: start, endTime: end, interruptibility, allDay: false }, note) : item,
      );
    } else {
      events = [
        ...events,
        withNote({
          id: uid(),
          title,
          allDay: false,
          interruptibility,
          source: "manual" as const,
          date: form.dataset.date || localYmd(now),
          endDate: null,
          startTime: start,
          endTime: end,
          start: null,
          end: null,
        }, note),
      ];
    }
    if (mode === "submit" && existingId) editingEventId = null;
    savePatch(person.id, { events }, { events: mergeGoogle(person, events) }, mode === "submit");
    return;
  }
  let blocks = person.routines[list];
  const existing = existingId ? blocks.find((item) => item.id === existingId) : undefined;
  if (existingId && !existing) return;
  if (existing) {
    if (
      existing.text === title &&
      existing.startTime === start &&
      existing.endTime === end &&
      existing.interruptibility === interruptibility &&
      (existing.note ?? "") === note
    ) {
      closeUnchanged();
      return;
    }
    blocks = blocks.map((item) => (item.id === existing.id ? withNote({ ...item, text: title, startTime: start, endTime: end, interruptibility }, note) : item));
  } else {
    if (blocks.length >= 24) {
      showBanner("Remove a block first. One routine holds 24.");
      return;
    }
    blocks = [...blocks, withNote({ id: uid(), text: title, interruptibility, startTime: start, endTime: end }, note)];
  }
  const routines = { ...person.routines, [list]: blocks };
  if (mode === "submit" && existingId) editingEventId = null;
  savePatch(person.id, { routines }, { routines }, mode === "submit");
}

/** A block with this note, or with none when it is blank. */
function withNote<T extends Block | DayEvent>(item: T, note: string): T {
  const { note: _old, ...rest } = item;
  return (note ? { ...rest, note } : rest) as T;
}

/** Adds a copy of a block to a date or a routine. The same block already there is left alone. */
function copyBlock(person: Person, target: HTMLElement): void {
  const title = (target.dataset.title ?? "").trim();
  const startTime = target.dataset.start ?? "";
  const endTime = target.dataset.end ?? "";
  const raw = target.dataset.interrupt;
  const note = (target.dataset.note ?? "").trim().slice(0, MAX_NOTE);
  const to = target.dataset.to ?? "";
  const label = target.textContent?.trim() ?? "";
  if (!title || parseHm(startTime) === null || parseHm(endTime) === null || startTime === endTime) return;
  const interruptibility: Interruptibility = raw === "available" || raw === "dnd" ? raw : "busy";
  copyingKey = null;
  if (to.startsWith("date:")) {
    const date = to.slice(5);
    const events = nonGoogle(person);
    if (events.some((item) => item.date === date && item.title === title && item.startTime === startTime && item.endTime === endTime)) {
      showBanner(`Already on ${label.toLowerCase()}.`);
      render();
      return;
    }
    const added: DayEvent = withNote({
      id: uid(),
      title,
      allDay: false,
      interruptibility,
      source: "manual",
      date,
      endDate: null,
      startTime,
      endTime,
      start: null,
      end: null,
    }, note);
    const next = [...events, added];
    savePatch(person.id, { events: next }, { events: mergeGoogle(person, next) });
    showBanner(`Copied to ${label.toLowerCase()}.`);
    return;
  }
  if (to !== "weekday" && to !== "weekend") return;
  const blocks = person.routines[to];
  if (blocks.some((item) => item.text === title && item.startTime === startTime && item.endTime === endTime)) {
    showBanner(`Already in ${label.toLowerCase()}.`);
    render();
    return;
  }
  if (blocks.length >= 24) {
    showBanner("Remove a block first. One routine holds 24.");
    render();
    return;
  }
  const routines = { ...person.routines, [to]: [...blocks, withNote({ id: uid(), text: title, interruptibility, startTime, endTime }, note)] };
  savePatch(person.id, { routines }, { routines });
  showBanner(`Copied to ${label.toLowerCase()}.`);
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

function adoptServerHousehold(next: Household, renderAfter: boolean): void {
  state = next;
  if (renderAfter) render();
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

function dayListOf(value: string | undefined): DayList {
  return value === "weekday" || value === "weekend" ? value : "today";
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
  const now = new Date();
  const sig = household.people
    .map((person) => {
      const shown = displayedStatus(person, now);
      return [person.id, person.name, shown.message, shown.interruptibility].join("\u001f");
    })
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

/** "3:00 PM – 5:00 PM", with the date on either end that is not today. */
function timeRange(start: Date, end: Date, hour12: boolean): string {
  const clock = (date: Date) => {
    const time = formatMinutes(date.getHours() * 60 + date.getMinutes(), hour12);
    if (localYmd(date) === localYmd(new Date())) return time;
    return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
  };
  return `${clock(start)} – ${clock(end)}`;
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

function paintableImage(image: string | null): string | null {
  if (!image) return null;
  if (/^\/api\/people\/[a-z0-9-]+\/background\.jpg(?:\?v=\d+)?$/.test(image)) return image;
  if (/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(image)) return image;
  return null;
}

function nextStyle(person: Person): string {
  const ink = nextInkOf(person) === "dark" ? "#1a1714" : "#fff";
  const image = paintableImage(person.background.image);
  if (image) {
    return `color:${ink};background-color:${lighten(person.background.color, 0.38)};background-image:linear-gradient(rgba(255,255,255,.55),rgba(255,255,255,.55)),url('${image}');background-size:cover;background-position:center`;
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
  const image = paintableImage(person.background.image);
  if (image) return `background-color:${color};background-image:linear-gradient(rgba(0,0,0,.28),rgba(0,0,0,.28)),url('${image}')`;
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

async function loadPhoto(file: File): Promise<ImageBitmap> {
  const options = { imageOrientation: "from-image" as const, resizeWidth: 720, resizeQuality: "medium" as const };
  try {
    return await createImageBitmap(file, options);
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("This phone could not read that photo. Try a JPEG from your gallery."));
        el.src = url;
      });
      return await createImageBitmap(img, options);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function compressImage(file: File): Promise<string> {
  if (file.size > 40_000_000) throw new Error("That photo is too big. Choose one under 40 MB.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await loadPhoto(file);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "This phone could not read that photo. Try a JPEG from your gallery.");
  }
  const scale = Math.min(1, 720 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    throw new Error("Could not read that photo.");
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let quality = 0.72;
  let url = canvas.toDataURL("image/jpeg", quality);
  while (url.length > 160_000 && quality > 0.4) {
    quality -= 0.08;
    url = canvas.toDataURL("image/jpeg", quality);
  }
  if (url.length > 220_000) throw new Error("That photo is too big to save. Try a smaller one.");
  return url;
}

window.addEventListener("pagehide", () => {
  persistDialogEdits(true);
  persistPendingCreates();
  flushDebounce();
});

async function startPhotoPick(personId: string): Promise<void> {
  const overrideFor = pickerOverrideFor;
  const popup = window.open("about:blank", "_blank");
  if (!popup) {
    showBanner("Allow pop-ups to choose a photo from Google Photos.");
    return;
  }
  let started: { pickerUri: string; pollIntervalMs?: number };
  try {
    started = await api<{ pickerUri: string; pollIntervalMs?: number }>(`/api/people/${personId}/photos/picker`, { method: "POST" });
  } catch (error) {
    popup.close();
    showBanner(error instanceof Error ? error.message : "Google Photos could not open.");
    return;
  }
  popup.location.href = started.pickerUri;
  stopPhotoPick();
  pickerPersonId = personId;
  pickerOverrideFor = overrideFor;
  showBanner("Choose a photo in the Google Photos tab. This page will update when you are done.");
  const startedAt = Date.now();
  const tick = async () => {
    if (Date.now() - startedAt > 5 * 60 * 1000) {
      stopPhotoPick(personId);
      showBanner("Photo picking timed out. Try again.");
      return;
    }
    const query = pickerOverrideFor ? "?apply=return" : "";
    const result = await api<{ done?: boolean; empty?: boolean; cancelled?: boolean; household?: Household; image?: string; imageName?: string | null }>(
      `/api/people/${personId}/photos/picker${query}`,
    );
    if (result.cancelled) {
      pickerOverrideFor = null;
      stopPhotoPick();
      showBanner("Photo picking was cancelled.");
      return;
    }
    if (result.done) {
      const targetId = pickerOverrideFor;
      pickerOverrideFor = null;
      stopPhotoPick();
      if (result.household) adoptServerHousehold(result.household, false);
      if (targetId && result.image) {
        const color = state?.people.find((person) => person.id === targetId)?.background.color ?? "#3ea2b1";
        setOverride(targetId, { color, image: result.image, imageName: result.imageName ?? null });
      } else render();
      showBanner(result.empty ? "No photo was chosen." : "Photo saved.");
    }
  };
  pickerTimer = window.setInterval(() => {
    void tick().catch((error: unknown) => {
      stopPhotoPick(personId);
      showBanner(error instanceof Error ? error.message : "Could not finish choosing that photo.");
    });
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
