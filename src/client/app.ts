import { buildAgenda, displayedStatus, formatMinutes, localYmd, prefersDarkInk } from "../schedule.ts";
import { INTERRUPT_ORDER } from "../types.ts";
import type { DayEvent, Household, Interruptibility, Person, Preset } from "../types.ts";

const DEVICE_KEY = "household-device-v1";
const SWATCHES = ["#1a4a58", "#7c3a45", "#245743", "#7a4e16", "#243856", "#5c3d55", "#3f5e62", "#6b3f2a"];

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
let pollTimer = 0;
const timers = new Map<string, number>();
const debounced = new Map<string, () => void>();

app.addEventListener("click", onClick);
app.addEventListener("change", onChange);
app.addEventListener("input", onInput);
app.addEventListener("submit", onSubmit);
app.addEventListener("focusout", () => {
  if (!rendering) flushDebounce();
});

void boot();

async function boot(): Promise<void> {
  try {
    state = await api<Household>("/api/household");
    loadError = null;
    noteSnapshot(state, true);
    render();
    armPoll();
  } catch {
    loadError = "The household server isn't responding.";
    render();
  }
}

function armPoll(): void {
  window.clearInterval(pollTimer);
  if (document.visibilityState === "hidden") return;
  pollTimer = window.setInterval(() => void poll(), 3000);
}

document.addEventListener("visibilitychange", () => {
  armPoll();
  if (document.visibilityState === "visible") void poll();
});

async function poll(): Promise<void> {
  if (!state || saves > 0 || document.visibilityState === "hidden") return;
  try {
    const response = await fetch(`/api/household?since=${state.revision}`, { headers: { accept: "application/json" } });
    if (response.status === 204) {
      if (offline) {
        offline = false;
        render();
      }
      return;
    }
    if (!response.ok) throw new Error("poll");
    const next = (await response.json()) as Household;
    offline = false;
    if (!state || next.revision === state.revision) return;
    if (shouldDeferRender()) {
      pending = next;
      return;
    }
    noteSnapshot(next, false);
    state = next;
    pending = null;
    render();
  } catch {
    if (state && !offline) {
      offline = true;
      render();
    }
  }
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
  if (!state) {
    return `<main class="stage"><div class="board single">${
      loadError
        ? `<p class="solo">${esc(loadError)}</p><button class="btn" type="button" data-action="retry">Try again</button>`
        : `<p class="solo">Loading the household…</p>`
    }</div></main>`;
  }
  const open = expandedId ? " has-open" : "";
  return `<main class="stage">
    <h1 class="sr-only">Household status</h1>
    ${offline ? `<p class="offline" role="status">Reconnecting to the household…</p>` : ""}
    <div class="board${open}">
      ${state.people.map((person) => personBar(person)).join("")}
    </div>
    ${banner ? `<p class="toast" role="status">${esc(banner)}</p>` : ""}
  </main>`;
}

function personBar(person: Person): string {
  const now = new Date();
  const display = displayedStatus(person, now);
  const open = expandedId === person.id;
  const ink = person.background.image ? "light" : prefersDarkInk(person.background.color) ? "dark" : "light";
  const message = display.message.trim();
  return `<article class="bar${open ? " open" : ""}" data-person="${esc(person.id)}" data-state="${display.interruptibility}" data-ink="${ink}" style="${barStyle(person)}">
    <button class="name-rail" type="button" data-action="toggle" aria-expanded="${open ? "true" : "false"}" aria-label="${esc(person.name)}. ${open ? "Close the day" : "Show the day"}">${esc(person.name)}</button>
    ${
      open
        ? panelHtml(person, now)
        : `<button class="face" type="button" data-action="toggle" aria-label="${esc(person.name)}: ${esc(message || "No status")}. Show the day">
            ${display.fromCalendar ? `<p class="from-cal">From calendar</p>` : ""}
            <p class="message${message ? "" : " empty"}">${esc(message || "Add a status")}</p>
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
    ${person.updatedAt ? `<p class="hint">Status saved ${esc(formatStamp(person.updatedAt, hour12))}.</p>` : ""}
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
        const on = !person.background.image && person.background.color.toLowerCase() === color;
        return `<button class="swatch" type="button" data-action="swatch" data-color="${color}" style="background:${color}" aria-label="${color}" aria-pressed="${on ? "true" : "false"}"></button>`;
      }).join("")}
      <label class="swatch" style="background:${esc(person.background.color)}" aria-label="Custom color">
        <input data-field="color" type="color" value="${esc(safeColor(person.background.color))}" aria-label="Custom color">
      </label>
    </div>
    <div class="row" style="margin-top:8px">
      <label class="btn ghost file">Use a photo<input data-field="photo" type="file" accept="image/*" hidden></label>
      ${person.background.image ? `<button class="linkish" type="button" data-action="remove-photo">Remove photo</button>` : ""}
    </div>
    <h3 class="section-label">Name</h3>
    <label class="field">Name
      <input data-field="name" type="text" maxlength="40" autocomplete="name" value="${esc(person.name)}">
    </label>
    ${person.name.startsWith("Person ") ? `<p class="hint">Placeholder — rename them here. The new name is shared.</p>` : ""}
    ${calendarHtml(person, hour12)}
    <div class="foot">
      <p class="hint">Shared on the household server, so the other phones see it.</p>
      <h3 class="section-label">This phone only</h3>
      <label class="check"><input data-device="vibrate" type="checkbox" ${loadPrefs().vibrate ? "checked" : ""}> <span>Vibrate when a status changes</span></label>
      <label class="check"><input data-device="hour24" type="checkbox" ${hour12 ? "" : "checked"}> <span>24-hour times</span></label>
    </div>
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

function agendaHtml(person: Person, now: Date, hour12: boolean): string {
  const items = buildAgenda(person.events, now);
  const notes = [
    person.events.some((event) => event.source === "example") ? "Example blocks are sample data, not a calendar." : "",
    person.events.some((event) => event.source === "google") ? "Calendar blocks came from the link saved on the server." : "",
  ].filter(Boolean);
  if (items.length === 0) return `<p class="empty">Nothing on the day yet. Add a block, or connect a calendar.</p>`;
  return `${notes.map((note) => `<p class="note">${esc(note)}</p>`).join("")}
    <ol class="agenda">
      ${items
        .map((item) => {
          if (item.kind === "open") return openRow(item.startMin, item.endMin, item.now, hour12);
          if (item.kind === "allday") return eventRow(item.event, true, hour12);
          return eventRow(item.event, item.now, hour12);
        })
        .join("")}
    </ol>
    ${
      person.events.some((event) => event.source === "example")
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
    <div class="slot-actions">
      <button class="linkish" type="button" data-action="use-event" data-event="${esc(event.id)}">Use as status</button>
      ${
        event.source === "google"
          ? ""
          : `<button class="linkish" type="button" data-action="edit-event" data-event="${esc(event.id)}">Edit</button>
             <button class="linkish" type="button" data-action="delete-event" data-event="${esc(event.id)}">Delete</button>`
      }
    </div>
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
  return `<details class="fold">
    <summary>Calendar link</summary>
    <p class="note">Paste one Google Calendar secret address in iCal format. It is stored on the household server, not in the app source. This is not a Google sign-in. Simple daily and weekly repeats can show; unusual repeat rules may not.</p>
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
  if (!target || !state) return;
  const action = target.dataset.action;
  const personId = target.closest<HTMLElement>("[data-person]")?.dataset.person;
  if (action === "retry") {
    loadError = null;
    render();
    void boot();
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
  if (action === "cycle") {
    const display = displayedStatus(person, new Date());
    const next = INTERRUPT_ORDER[(INTERRUPT_ORDER.indexOf(display.interruptibility) + 1) % INTERRUPT_ORDER.length] ?? "available";
    if (display.fromCalendar) showBanner("Showing the icon you picked. Calendar follow is off.");
    savePatch(person.id, { interruptibility: next, followCalendar: false }, { interruptibility: next, followCalendar: false });
    return;
  }
  if (action === "pick-interrupt") {
    const value = target.dataset.value;
    if (value !== "available" && value !== "busy" && value !== "dnd") return;
    savePatch(person.id, { interruptibility: value, followCalendar: false }, { interruptibility: value, followCalendar: false });
    return;
  }
  if (action === "apply-preset") {
    const preset = person.presets.find((item) => item.id === target.dataset.preset);
    if (!preset) return;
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
    const background = { color, image: null };
    savePatch(person.id, { background }, { background });
    return;
  }
  if (action === "remove-photo") {
    const background = { color: person.background.color, image: null };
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
    patchLocal(personId, { background: { color, image: null } });
    const bar = target.closest<HTMLElement>(".bar");
    if (bar) {
      bar.style.backgroundColor = color;
      bar.style.backgroundImage = "none";
      bar.dataset.ink = prefersDarkInk(color) ? "dark" : "light";
    }
    debounce(`color:${personId}`, 250, () => {
      savePatch(personId, { background: { color, image: null } }, undefined, false);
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
  if (target.dataset.field === "follow") {
    savePatch(personId, { followCalendar: target.checked }, { followCalendar: target.checked });
    return;
  }
  if (target.dataset.field === "photo" && target.files?.[0]) {
    const file = target.files[0];
    void compressImage(file)
      .then((image) => {
        const color = state?.people.find((person) => person.id === personId)?.background.color ?? "#1a4a58";
        const background = { color, image };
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

function barStyle(person: Person): string {
  const color = safeColor(person.background.color);
  const image =
    person.background.image && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(person.background.image)
      ? person.background.image
      : null;
  if (!image) return `background-color:${color}`;
  return `background-color:${color};background-image:linear-gradient(rgba(0,0,0,.28),rgba(0,0,0,.28)),url("${image}")`;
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

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
