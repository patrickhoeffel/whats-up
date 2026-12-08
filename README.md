# whats-up

A project to let others know whether or not I am available.

A portrait phone board for four people. Each bar shows a name down the left edge, a background that person chose, what they are up to, and an icon for whether they can be interrupted. Tap a bar to see that person's day. Presets apply a message and an icon in one tap, and each person can edit their own.

Patrick Hoeffel and Sue are named. The other two start as Person 3 and Person 4. Rename them in the bar; the new names are shared.

## Run

Node.js 22 or newer.

```bash
npm install
npm start
```

`npm start` builds the app, then runs one Node process. Open [http://localhost:8787](http://localhost:8787).

The server listens on `0.0.0.0` and `PORT` (default `8787`). A phone on the same Wi-Fi can use this computer's LAN address, for example `http://192.168.1.20:8787`. Set `HOST` to override the bind address.

## How the UI and backend are packaged

TypeScript source is in `src/`. `npm run build` uses esbuild to write an uncommitted `dist/` folder:

- `dist/server.js` — the API and the static file server
- `dist/public/` — the built page, CSS, and client bundle

Production is a single process: `node dist/server.js`, run from this directory. There is no separate frontend host. After the build, the server has no runtime npm dependencies.

## Where shared data is stored

Every phone reads and writes one household file. That file is the source of truth for:

- names
- background color or photo
- current message
- interruptibility
- presets
- the day schedule
- an optional private Google Calendar iCal link

Default path: `data/household.json`, beside `dist/` (the parent of the server file). Override it with `DATA_FILE=/var/household/household.json`.

The first launch creates the file. Patrick and Sue have a couple of day blocks marked as examples. Those blocks are sample data so the day view has something to look at. The UI labels them Example. They are not from a calendar, and they do not change anyone's status.

Run one Node process. Two processes writing the same file can overwrite each other.

The browser does not keep the household. It only remembers preferences for that phone: vibrate when a status changes, and 12-hour or 24-hour times (`localStorage` key `household-device-v1`).

### What a deploy needs for the file to persist

The process has to see the same data file after a restart. If the host wipes the app directory on each deploy, which is common for a container without a volume, mount a durable disk and point `DATA_FILE` at a path on that disk, or mount the disk at `data/`. Replacing the code does not remove the file when `data/` or `DATA_FILE` lives outside the replaced files.

No hosted database is required.

## Calendar

In a person's day, open Calendar link and paste one Google Calendar secret address in iCal format (`https://calendar.google.com/calendar/ical/...`). The server downloads it. The link is stored only in the household file, not in git, and the API does not send the link back to the phones.

Loaded events are marked Calendar. A checkbox can show the current loaded event on the bar until it ends. Example blocks never do that. Tapping a preset or the interruptibility icon turns calendar follow off.

Saved links refresh about every 10 minutes, and when someone taps Refresh. Simple daily, weekly, monthly, and yearly repeats are expanded. This is not a Google sign-in.

### What Google Calendar still needs

- OAuth for each person, if you would rather not paste a secret iCal link
- Push updates when a meeting starts, instead of a refresh every few minutes
- The long tail of repeat rules, exceptions, and time zones
- A login, or a private network, if the server is reachable from the public internet. Anyone who can open the URL can see and edit the household.

## Tests

```bash
npm test
npm run typecheck
```
