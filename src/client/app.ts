import { applyPersonOrder, normalizeOrder } from "../order.ts";
import { buildAgenda, displayedStatus, formatMinutes, localYmd, prefersDarkInk } from "../schedule.ts";
import { INTERRUPT_ORDER } from "../types.ts";
import type { DayEvent, Household, Interruptibility, Person, Preset } from "../types.ts";

const DEVICE_KEY = "household-device-v1";
const ORDER_BOOK_KEY = "whatsup-viewer-order-v1";
const SWATCHES = ["#1a4a58", "#7c3a45", "#245743", "#7a4e16", "#243856", "#5c3d55", "#3f5e62", "#6b3f2a"];
const GRADIENTS: Array<[string, string]> = [
  ["#1a4a58", "#7eb8c9"],
  ["#7c3a45", "#e7b3b8"],
  ["#1e3a34", "#8fd0a4"],
  ["#243856", "#e3c27a"],
  ["#3d2c4a", "#d7a3c3"],
  ["#4a2c1a", "#f0c27a"],
];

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
let saves = 0;
let saveSeq = 0;
let queue: Promise<void> = Promise.resolve();
let lastSig = "";
let pickerTimer = 0;
let pickerPersonId: string | null = null;
const timers = new Map<string, number>();
const debounced = new Map<string, () => void>();

type SessionInfo = {
  oauthConfigured: boolean;
  personId: string | null;
  mode: "google" | "dev" | null;
  email: string | null;
  accountKey: string | null;
  people: Array<{ id: string; name: string }>;
};

let session: SessionInfo = { oauthConfigured: false, personId: null, mode: null, email: null, accountKey: null, people: [] };
let viewerOrder: string[] | null = null;
let editingOrder = false;
let dragId: string | null = null;
let dragPointer: number | null = null;
let statusEditId: string | null = null;
let holdTimer = 0;
let holdPointer: number | null = null;
let holdStartX = 0;
let holdStartY = 0;
let suppressClick = false;

app.addEventListener("click", onClick);
app.addEventListener("change", onChange);
app.addEventListener("input", onInput);
app.addEventListener("submit", onSubmit);
app.addEventListener("focusout", () => {
  if (!rendering) flushDebounce();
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
    const authError = new URLSearchParams(location.search).get("auth");
    if (authError) {
      banner = authMessage(authError);
      history.replaceState({}, "", "/");
    }
    if (session.oauthConfigured && !session.personId) {
      state = null;
      loadError = null;
      render();
      return;
    }
    state = await api<Household>("/api/household");
    loadError = null;
    noteSnapshot(state, true);
    render();
    const me = state.people.find((person) => person.id === session.personId);
    if (me && (me.hasCalendar || me.calendarConnected)) void refreshCalendar(me.id);
  } catch {
    loadError = "The household server isn't responding.";
    render();
  }
}

async function refreshBoard(): Promise<void> {
  const next = await api<Household>("/api/household");
  noteSnapshot(next, false);
  state = next;
  pending = null;
  offline = false;
  render();
  const me = next.people.find((person) => person.id === session.personId);
  if (me && (me.hasCalendar || me.calendarConnected)) await refreshCalendar(me.id);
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
  if (!(event.target instanceof Element)) return;
  if (event.target.closest(".status-rail, .panel, .status-edit, .who, [data-drag-handle]")) return;
  const bar = event.target.closest<HTMLElement>(".bar");
  if (!bar?.dataset.person || bar.dataset.person !== session.personId) return;
  holdPointer = event.pointerId;
  holdStartX = event.clientX;
  holdStartY = event.clientY;
  window.clearTimeout(holdTimer);
  const personId = bar.dataset.person;
  holdTimer = window.setTimeout(() => {
    holdTimer = 0;
    suppressClick = true;
    statusEditId = personId;
    expandedId = null;
    render();
  }, 450);
}

function onPointerMove(event: PointerEvent): void {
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
  if (code === "taken") return "That Google account is already linked to someone else.";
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
      state = pending;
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

function view(): string {
  if (session.oauthConfigured && !session.personId && !loadError) return signInScreen();
  if (!state) {
    return `<main class="stage"><div class="board single">${
      loadError
        ? `<p class="solo">${esc(loadError)}</p><button class="btn" type="button" data-action="retry">Try again</button>`
        : `<p class="solo">Loading the household…</p>`
    }</div></main>`;
  }
  if (session.oauthConfigured && !session.personId) return signInScreen();
  const open = expandedId ? " has-open" : "";
  return `<main class="stage">
    <h1 class="sr-only">Household status</h1>
    ${identityBar()}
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
  return `<main class="stage"><div class="board single">
    <h1 class="solo">Sign in with Google</h1>
    <p class="hint">Each person uses their own Gmail account. That loads their calendar and lets them pick a background from Google Photos.</p>
    ${session.people.map((person) => `<a class="btn" href="/api/auth/google/start?personId=${esc(person.id)}">Sign in as ${esc(person.name)}</a>`).join("")}
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </div></main>`;
}

function identityBar(): string {
  if (!session.oauthConfigured) {
    return `<div class="who">
      <span>Google sign-in is not set up. This browser is ${esc(session.people.find((person) => person.id === session.personId)?.name || "everyone")}.</span>
      <span class="who-actions">
        ${session.people.map((person) => `<button type="button" data-action="dev-sign-in" data-person-choice="${esc(person.id)}">${esc(person.name)}</button>`).join("")}
        <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
        <button type="button" data-action="refresh-board">Refresh</button>
      </span>
    </div>`;
  }
  const name = session.people.find((person) => person.id === session.personId)?.name ?? "Signed in";
  return `<div class="who">
    <span>${esc(name)}${session.email ? ` · ${esc(session.email)}` : ""}</span>
    <span class="who-actions">
      <button type="button" data-action="edit-order">${editingOrder ? "Done" : "Edit order"}</button>
      <button type="button" data-action="refresh-board">Refresh</button>
      <button type="button" data-action="sign-out">Sign out</button>
    </span>
  </div>`;
}

function personBar(person: Person): string {
  const now = new Date();
  const display = displayedStatus(person, now);
  const open = expandedId === person.id;
  const ink = barInk(person);
  const message = display.message.trim();
  const setAt = person.statusSetAt ? formatStatusWhen(person.statusSetAt, effectiveHour12()) : "";
  return `<article class="bar${open ? " open" : ""}" data-person="${esc(person.id)}" data-state="${display.interruptibility}" data-ink="${ink}" style="${barStyle(person)}">
    ${editingOrder ? `<button type="button" class="drag-handle" data-drag-handle aria-label="Drag ${esc(person.name)}"><i></i><i></i><i></i></button>` : ""}
    <button class="name-rail" type="button" data-action="toggle" aria-expanded="${open ? "true" : "false"}" aria-label="${esc(person.name)}. ${open ? "Close the day" : "Show the day"}">${esc(person.name)}</button>
    ${
      statusEditId === person.id
        ? presetHoldPanel(person)
        : open
          ? isSelf(person)
            ? panelHtml(person, now)
            : canSetStatus(person)
              ? othersStatusPanel(person, now)
              : readOnlyPanel(person, now)
        : `<button class="face" type="button" data-action="toggle" aria-label="${esc(person.name)}: ${esc(message || "No status")}. Show the day">
            ${display.fromCalendar ? `<p class="from-cal">From calendar</p>` : ""}
            <p class="message${message ? "" : " empty"}">${esc(message || "Add a status")}</p>
            ${setAt ? `<p class="set-at">${esc(setAt)}</p>` : ""}
          </button>`
    }
    <button class="status-rail" type="button" data-action="cycle" aria-label="${esc(person.name)}, ${esc(INTERRUPT[display.interruptibility].label)}. Change interruptibility">
      <span class="glyph">${icon(display.interruptibility)}</span>
      <span class="word">${esc(INTERRUPT[display.interruptibility].short)}</span>
    </button>
  </article>`;
}

function panelHtml(person: Person, now: Date): string {
  const hour12 = effectiveHour12();
  const display = displayedStatus(person, now);
  return `<div class="panel">
    <label class="check"><input data-field="allow-others" type="checkbox" ${person.allowOthersToSetStatus ? "checked" : ""}> <span>Others can set my status</span></label>
    ${
      display.fromCalendar
        ? `<p class="note">The bar is showing “${esc(display.message)}” from the calendar. The saved message is below.</p>`
        : ""
    }
    <div class="panel-top">
      <label class="field grow">Up to
        <textarea data-field="message" rows="2" maxlength="140" placeholder="What are you up to?">${esc(person.message)}</textarea>
      </label>
      <button class="text-btn" type="button" data-action="collapse">Close</button>
    </div>
    <div class="picks" role="radiogroup" aria-label="Interruptibility">
      ${INTERRUPT_ORDER.map((key) => {
        const selected = person.interruptibility === key;
        return `<button class="pick" type="button" data-action="pick-interrupt" data-value="${key}" role="radio" aria-checked="${selected ? "true" : "false"}">${icon(key)}<span>${esc(INTERRUPT[key].label)}</span></button>`;
      }).join("")}
    </div>
    ${person.statusSetAt ? `<p class="hint">${esc(formatStatusWhen(person.statusSetAt, hour12))}.</p>` : ""}
    <h3 class="section-label">Default status</h3>
    <label class="field">Message
      <input data-field="default-message" type="text" maxlength="140" value="${esc(person.defaultMessage)}" placeholder="Open">
    </label>
    <div class="picks" role="radiogroup" aria-label="Default interruptibility">
      ${INTERRUPT_ORDER.map((key) => {
        const selected = person.defaultInterruptibility === key;
        return `<button class="pick" type="button" data-action="default-interrupt" data-value="${key}" role="radio" aria-checked="${selected ? "true" : "false"}">${icon(key)}<span>${esc(INTERRUPT[key].label)}</span></button>`;
      }).join("")}
    </div>
    <label class="field">Revert after
      <input data-field="default-duration" type="number" min="1" max="10080" inputmode="numeric" placeholder="Minutes, blank keeps the status" value="${person.defaultDurationMinutes ?? ""}">
    </label>
    <p class="hint">After this many minutes the status returns to the default. Blank means it stays until someone changes it.</p>
    ${presetsHtml(person)}
    <div class="day-head">
      <h3>Today</h3>
      <p class="day-title">${esc(dayLabel(now))}</p>
    </div>
    ${agendaHtml(person, now, hour12)}
    ${addForm(now)}
    <h3 class="section-label">Background</h3>
    <div class="swatches">
      ${SWATCHES.map((color) => {
        const on = !person.background.image && !person.background.gradient && person.background.color.toLowerCase() === color;
        return `<button class="swatch" type="button" data-action="swatch" data-color="${color}" style="background:${color}" aria-label="${color}" aria-pressed="${on ? "true" : "false"}"></button>`;
      }).join("")}
      <label class="swatch" style="background:${esc(person.background.color)}" aria-label="Custom color">
        <input data-field="color" type="color" value="${esc(safeColor(person.background.color))}" aria-label="Custom color">
      </label>
    </div>
    <h3 class="section-label">Gradient</h3>
    <div class="swatches">
      ${GRADIENTS.map(([from, to]) => {
        const current = person.background.gradient;
        const on = !person.background.image && current?.from === from && current?.to === to;
        return `<button class="swatch gradient" type="button" data-action="gradient" data-from="${from}" data-to="${to}" style="background:linear-gradient(160deg, ${from}, ${to})" aria-label="Gradient ${from} to ${to}" aria-pressed="${on ? "true" : "false"}"></button>`;
      }).join("")}
    </div>
    <div class="times">
      <label class="field">From
        <input data-field="gradient-from" type="color" value="${esc(safeColor(person.background.gradient?.from ?? person.background.color))}" aria-label="Gradient start">
      </label>
      <label class="field">To
        <input data-field="gradient-to" type="color" value="${esc(safeColor(person.background.gradient?.to ?? "#e7b3b8"))}" aria-label="Gradient end">
      </label>
    </div>
    <div class="row" style="margin-top:8px">
      <label class="btn ghost file">Use a photo<input data-field="photo" type="file" accept="image/*" hidden></label>
      ${person.hasPhotos ? `<button class="btn ghost" type="button" data-action="pick-photo">Google Photos</button>` : ""}
      ${pickerPersonId === person.id ? `<button class="linkish" type="button" data-action="cancel-photo">Cancel pick</button>` : ""}
      ${person.background.image ? `<button class="linkish" type="button" data-action="remove-photo">Remove photo</button>` : ""}
    </div>
    ${person.googleEmail ? `<p class="hint">Google account ${esc(person.googleEmail)}. <button class="linkish" type="button" data-action="disconnect-google">Disconnect</button></p>` : ""}
    <h3 class="section-label">Name on the bar</h3>
    <label class="field">Shown on the side
      <input data-field="name" type="text" maxlength="40" autocomplete="name" value="${esc(person.name)}">
    </label>
    <p class="hint">This is the name written on the side of the bar.</p>
    ${calendarHtml(person, hour12)}
    <div class="foot">
      <p class="hint">Shared on the household server, so the other phones see it.</p>
      <h3 class="section-label">This phone only</h3>
      <label class="check"><input data-device="vibrate" type="checkbox" ${loadPrefs().vibrate ? "checked" : ""}> <span>Vibrate when a status changes</span></label>
      <label class="check"><input data-device="hour24" type="checkbox" ${hour12 ? "" : "checked"}> <span>24-hour times</span></label>
    </div>
  </div>`;
}

function presetHoldPanel(person: Person): string {
  return `<div class="status-edit">
    <p class="status-edit-title">Set your status</p>
    <div class="chips">
      ${person.presets
        .map(
          (preset) =>
            `<button class="chip" type="button" data-action="apply-preset" data-preset="${esc(preset.id)}">${esc(preset.label)}</button>`,
        )
        .join("")}
    </div>
    <button class="text-btn" type="button" data-action="close-status-edit">Done</button>
  </div>`;
}

function othersStatusPanel(person: Person, now: Date): string {
  return `<div class="panel">
    <div class="panel-top">
      <label class="field grow">Up to
        <textarea data-field="message" rows="2" maxlength="140">${esc(person.message)}</textarea>
      </label>
      <button class="text-btn" type="button" data-action="collapse">Close</button>
    </div>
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
  </div>`;
}

function readOnlyPanel(person: Person, now: Date): string {
  const display = displayedStatus(person, now);
  return `<div class="panel">
    <div class="panel-top"><p class="day-title">${esc(display.message || "No status")}</p><button class="text-btn" type="button" data-action="collapse">Close</button></div>
    <p class="meta">${esc(INTERRUPT[display.interruptibility].label)}</p>
    ${agendaHtml(person, now, effectiveHour12(), true)}
    <p class="hint">${esc(person.name)} doesn't allow other people to set their status.</p>
  </div>`;
}

function presetsHtml(person: Person): string {
  if (editingPresets) {
    return `<div class="row-head"><h3>Presets</h3><button class="text-btn" type="button" data-action="done-presets">Done</button></div>
      <button class="btn ghost" type="button" data-action="save-preset">Save current</button>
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
          const active = preset.message === person.message && preset.interruptibility === person.interruptibility;
          return `<button class="chip${active ? " active" : ""}" type="button" data-action="apply-preset" data-preset="${esc(preset.id)}">${esc(preset.label)}</button>`;
        })
        .join("")}
      <button class="chip" type="button" data-action="save-preset">Save current</button>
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
      <button class="btn" type="submit">Save block</button>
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
  return `<details class="fold">
    <summary>Calendar</summary>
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
  </details>`;
}

function onClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-action]") : null;
  if (suppressClick) {
    suppressClick = false;
    const action = target?.dataset.action;
    if (action !== "apply-preset" && action !== "close-status-edit") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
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
    void refreshBoard().catch((error: unknown) => showBanner(error instanceof Error ? error.message : "Couldn't refresh."));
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
    void startPhotoPick(personId);
    return;
  }
  if (action === "cancel-photo" && personId) {
    stopPhotoPick(personId);
    render();
    return;
  }
  if (action === "disconnect-google" && personId) {
    void api<Household>(`/api/people/${personId}/google`, { method: "DELETE" }).then((next) => {
      state = next;
      render();
    });
    return;
  }
  if (!personId && action !== "retry") return;
  const person = state.people.find((item) => item.id === personId);
  if (!person && action !== "retry") return;
  if (!person) return;

  if (action === "toggle") {
    expandedId = expandedId === person.id ? null : person.id;
    if (expandedId !== person.id) {
      editingPresets = false;
      editingEventId = null;
    } else {
      editingPresets = false;
      editingEventId = null;
    }
    render();
    return;
  }
  if (action === "collapse") {
    expandedId = null;
    editingPresets = false;
    editingEventId = null;
    render();
    return;
  }
  if (action === "close-status-edit") {
    statusEditId = null;
    render();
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
    const preset = person.presets.find((item) => item.id === target.dataset.preset);
    if (!preset) return;
    statusEditId = null;
    savePatch(
      person.id,
      { message: preset.message, interruptibility: preset.interruptibility, followCalendar: false },
      { message: preset.message, interruptibility: preset.interruptibility, followCalendar: false },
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
  if (action === "swatch") {
    const color = target.dataset.color;
    if (!color) return;
    const background = { color, image: null, gradient: null };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "gradient") {
    const from = target.dataset.from;
    const to = target.dataset.to;
    if (!from || !to) return;
    const background = { color: from, image: null, gradient: { from, to } };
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
  if (field === "message") {
    patchLocal(personId, { message: target.value.slice(0, 140) });
    debounce(`message:${personId}`, 400, () => {
      const message = state?.people.find((person) => person.id === personId)?.message ?? "";
      savePatch(personId, { message }, undefined, false);
    });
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
  if (!(target instanceof HTMLInputElement) || !state) return;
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
  if (target.dataset.field === "follow") {
    savePatch(personId, { followCalendar: target.checked }, { followCalendar: target.checked });
    return;
  }
  if (target.dataset.field === "photo" && target.files?.[0]) {
    const file = target.files[0];
    void compressImage(file)
      .then((image) => {
        const color = state?.people.find((person) => person.id === personId)?.background.color ?? "#1a4a58";
        const background = { color, image, gradient: null };
        savePatch(personId, { background }, { background });
      })
      .catch((error: unknown) => {
        showBanner(error instanceof Error ? error.message : "Could not use that photo.");
      });
  }
}

function onSubmit(event: SubmitEvent): void {
  event.preventDefault();
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !state) return;
  const personId = form.closest<HTMLElement>("[data-person]")?.dataset.person;
  const person = state.people.find((item) => item.id === personId);
  if (!person) return;
  const data = new FormData(form);
  const title = String(data.get("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const start = String(data.get("start") || "");
  const end = String(data.get("end") || "");
  const interruptRaw = String(data.get("interrupt") || "");
  const interruptibility = interruptRaw === "available" || interruptRaw === "busy" || interruptRaw === "dnd" ? interruptRaw : null;
  if (!title || !/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(end) || end <= start) {
    showBanner("Add a title and an end time after the start.");
    return;
  }
  const existingId = form.dataset.editEvent;
  let events = nonGoogle(person);
  if (existingId) {
    events = events.map((item) =>
      item.id === existingId
        ? {
            ...item,
            title,
            startTime: start,
            endTime: end,
            interruptibility,
            source: "manual",
            date: localYmd(new Date()),
            allDay: false,
          }
        : item,
    );
    editingEventId = null;
  } else {
    events = [
      ...events,
      {
        id: uid(),
        title,
        allDay: false,
        interruptibility,
        source: "manual",
        date: localYmd(new Date()),
        endDate: null,
        startTime: start,
        endTime: end,
        start: null,
        end: null,
      },
    ];
  }
  savePatch(person.id, { events }, { events: mergeGoogle(person, events) });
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
    state = next;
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
    state = next;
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
    state = next;
    pending = null;
    noteSnapshot(next, true);
    render();
  } catch (error) {
    showBanner(error instanceof Error ? error.message : "Could not remove the calendar link.");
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
      state = next;
      pending = null;
      offline = false;
      noteSnapshot(next, true);
      if (renderAfter && !shouldDeferRender()) render();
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
    state = next;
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
  render();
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

function minutesToHm(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function uid(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function safeColor(value: string): string {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : "#1a4a58";
}

function barInk(person: Person): "light" | "dark" {
  if (person.background.image) return "light";
  const gradient = person.background.gradient;
  if (gradient) {
    const fromDark = prefersDarkInk(gradient.from);
    const toDark = prefersDarkInk(gradient.to);
    if (fromDark && toDark) return "dark";
    return "light";
  }
  return prefersDarkInk(person.background.color) ? "dark" : "light";
}

function barStyle(person: Person): string {
  const color = safeColor(person.background.color);
  const image =
    person.background.image && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(person.background.image)
      ? person.background.image
      : null;
  if (image) return `background-color:${color};background-image:linear-gradient(rgba(0,0,0,.28),rgba(0,0,0,.28)),url("${image}")`;
  const gradient = person.background.gradient;
  if (gradient) {
    const from = gradient.from.toLowerCase();
    const to = gradient.to.toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(from) && /^#[0-9a-f]{6}$/.test(to)) {
      const mixed = prefersDarkInk(from) !== prefersDarkInk(to);
      const wash = mixed ? "linear-gradient(rgba(0,0,0,.35),rgba(0,0,0,.35))," : "";
      return `background-color:${from};background-image:${wash}linear-gradient(160deg, ${from}, ${to})`;
    }
  }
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
  if (!pickerTimer || !pickerPersonId) return;
  const id = pickerPersonId;
  stopPhotoPick();
  void fetch(`/api/people/${id}/photos/picker`, { method: "DELETE", keepalive: true });
});

async function startPhotoPick(personId: string): Promise<void> {
  const started = await api<{ pickerUri: string; pollIntervalMs?: number }>(`/api/people/${personId}/photos/picker`, { method: "POST" });
  window.open(started.pickerUri, "_blank", "noopener");
  stopPhotoPick();
  pickerPersonId = personId;
  const startedAt = Date.now();
  const tick = async () => {
    if (Date.now() - startedAt > 5 * 60 * 1000) {
      stopPhotoPick(personId);
      showBanner("Photo picking timed out.");
      return;
    }
    const result = await api<{ done?: boolean; empty?: boolean; cancelled?: boolean; household?: Household }>(
      `/api/people/${personId}/photos/picker`,
    );
    if (result.cancelled) {
      stopPhotoPick();
      return;
    }
    if (result.done) {
      stopPhotoPick();
      if (result.household) state = result.household;
      render();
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
