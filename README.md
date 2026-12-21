# whats-up

A project to let others know whether or not I am available.

A portrait phone board for four people. Each bar shows a name down the left edge, a background that person chose, what they are up to, and an icon for whether they can be interrupted. Tap a bar to see that person's day. Presets apply a status and an icon in one tap, and each person can edit their own.

The banner shows the app's 9:00 clock icon, a large clock, and the version under it. The browser tab is named What's Up, and the page has a web app manifest, so a phone can add it to the home screen.

<p>
  <img src="docs/screenshots/board.png" alt="The board on a phone, with a bar each for Pat, Sue, Jon, and Sam showing Now and Next" width="300">
  <img src="docs/screenshots/set-now.png" alt="The Set Now popup open on Pat's bar, with presets, status, note, and availability" width="300">
</p>

The board, and Set Now open on your own bar. Both are a local run with the starter household and no Google sign-in.

The bars start labeled Pat, Sue, Jon, and Sam. Patrick and Sue are the first two. Jon and Sam are the default side labels for the other two, and each person can change the name on their own bar. Those four people, their starter messages, and their starter backgrounds are created in code by `defaultHousehold()` in `src/store.ts` the first time a household file or Firestore database is empty. There is no separate config file. An existing household is not rewritten when those defaults change.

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
- `dist/public/` — the built page, CSS, client bundle, the clock icon, the home-screen icons, and the web app manifest

Production is a single process: `node dist/server.js`. It listens on `PORT` (Cloud Run sets this; local default is `8787`) and `HOST` (default `0.0.0.0`). The runtime dependency is `firebase-admin`, used only when Firestore is selected.

The version is `1.0.` and a build number. A local run stays on `1.0.0`. On Cloud Run, each new revision claims the next build number once, from `household/release` in Firestore, so the first deploy shows `1.0.1`. Restarts and extra instances of the same revision keep their number. `/api/session` returns the version.

## Where shared data is stored

Phones share one household record: names, a background (solid color or photo), message, interruptibility, presets, a weekday routine and a weekend routine, blocks for today, and an optional private Google Calendar iCal link. The browser does not keep that record. It only remembers vibrate-on-change and 12-hour or 24-hour time (`localStorage` key `household-device-v1`).

### A day of blocks

Each person can lay out a whole day under **My day**, at the top of their setup. A block has words, an availability, a start, and an end. There are three lists:

- **Weekdays** repeats Monday to Friday.
- **Weekends** repeats Saturday and Sunday.
- **‹ Today ›** holds blocks for one date only. They sit on top of the routine. The arrows flip to tomorrow and up to three weeks ahead, so you can plan a day the night before. Calendar events load about three days ahead.

The bar plays the day as the clock moves: each block shows from its start to its end, and the person's default status (for example "Open") shows in the gaps. A block whose end is earlier than its start runs past midnight. A routine holds up to 24 blocks.

A block can carry an optional **Note** of up to 200 characters, such as "Text me, I'll call back." It shows in small italics at the bottom of the bar while that block is Now or Next, and when the bar is swiped to it, and under the block's name in the day list. Copying a block copies its note, and **Use as status** keeps it. Now and Next have a **Note** field too, in the Set Now and Set Next popups. A note on Now stays with that status until it ends or you set a new one. A note on Next moves to Now when Next starts. Picking a preset keeps whatever is in the Note field. Calendar events have no note.

Each block in the list has **Edit** and **Copy**. Copy offers Tomorrow (or Next day), Same day next week, Weekdays, and Weekend days; from a routine tab it offers Today, Tomorrow, and the other routine. Calendar events can be copied too, which makes them your own blocks. A calendar event's Edit changes only its availability. A copy that is already there is not added twice. The form for adding a new block is a separate card under the list.

Blocks may overlap. Nothing is rejected or changed. The block that started later shows, and the earlier one comes back when the later one ends, if it is still running. The list marks both with **Overlaps**.

When a block and a timed Google Calendar event cover the same time, one switch per person decides: **Calendar wins** (the starting choice) or **My blocks win**. The side that loses still shows wherever the other has nothing. All-day calendar items are listed in the day but never take the bar.

A status set by hand (typed, a preset, or the availability icon) shows until the next block or calendar event starts, or until the **Revert to default** timer runs out, whichever comes first. The timer starts at 60 minutes. With the timer blank, a hand-set status waits for the next block. If a block was already running when the status was set, that block comes back when the timer ends.

Now and Next each have **Starts at** and **Ends at**. Ends at is filled in with the end the day already gives: the timer or the next block, whichever comes first. Type a different end to set it yourself. A typed end holds the status until that time, over any blocks or calendar events, and then the day takes over again. Clear the field to go back to the timer and the next block. A typed end applies to that one status only; the timer stays as it is for next time.

Each bar is split side to side unless that person turns Next off on their own setup page. The choice is stored with them, and it starts on. Now, on the left, is the current status and when it started, with that availability shown beside it. Next, on the right, is a lighter tone of the same solid color, with a smaller availability mark for the upcoming change. Nothing scheduled has no availability mark. On your own bar, tap Now to set Now and tap Next to set Next, including when it starts and ends. Tap the availability icon for a small menu that changes only your availability. Tap your name for all of your settings. Tapping someone else's bar shows their status and their day. Swipe any bar left to step through what comes next today and tomorrow, or right to see what came earlier today. On your own bar, tap anything Later to change it in a **Later** popup: its words, note, availability, start, and end. The change is for that day only. A routine block changed this way stays as it is on every other day, and shows as Changed today in My day; delete that one-day block to bring the routine block back. Open time becomes a block of its own for that day. A planned Next opens Set Next, and Now opens Set Now. Tap something Earlier, or wait 20 seconds, to go back to now.

### Presets and saving

A preset is one string: the text on the button is the status it sets. Each person can keep up to 12. The plus at the end of a preset list opens a status field, and the preset is added when you leave that field. Only the preset that matches the current status and availability is filled in. Older records that stored a separate label and message are rewritten the next time the board is read, keeping the words that were on the button.

There is no Save button. Typing, times, and availability are saved as you go. Escape, the X in the upper right, and a tap outside a dialog all close it and keep what was entered.

### Photos

A photo background is stored as a JPEG beside the person record, not inside it. The record only says a photo is stored, and signed-in viewers load it from `/api/people/{id}/background.jpg`.

A photo from the phone is shrunk in the browser to at most 720 pixels on the long side before it is sent. A Google Photos pick is downloaded by the server at 640 pixels wide, then 320 if that does not work. A photo that still does not fit, or is not a JPEG, is not saved, and the page shows the reason.

### Sharing

Each person's settings have a **Sharing** panel, closed until you open it. It lists everyone else with a checkbox, all checked to start. Uncheck someone and they no longer see your status, your day, or your presets: your bar on their board shows only your name, your color, and "Not shared with you". The server leaves that information out of what it sends them, so it is not just hidden on the page. Who you have unchecked is only sent to you. A local browser that has not chosen who it is still sees everyone. The choices are your own presets, plus your default status (for example "Open") first. Rename or delete any preset, including Asleep, and it stays that way. A Next you set is what the bar shows until that time; then it becomes Now the next time the board is opened or refreshed. If you have not set a Next, the Next side shows the soonest real change in the day: the next block or calendar event, or the return to an earlier block or to your default. Set Next then opens with that change already filled in (its words, availability, note, start, and end), so it matches the card. Closing it untouched saves nothing. Change anything and it becomes a Next of your own, keeping the end it showed so it covers the whole block. The time says "since 9:00 AM" on the same day and includes the date when the status was set on another day. Setup opens on My day. Now and Next are set from the bar, with a tap or a press and hold, not from setup. Below My day, setup keeps color, name, Show Next, and who can set your status in view. Calendar and Default status stay collapsed until you open them.

The time on a bar is when the current message or interruptibility was set, for every person. A status set by hand starts on the quarter hour at or before that moment (or when a block or calendar event started since then), and its timer ends on the quarter hour at or after, so set at 22:26 with a 60-minute timer it reads 22:15 – 23:30. A Starts at you type is kept as typed. A planned Next that is not for today says which day it is on, and Next is only saved again when you change it. Changing a name or background does not move it. A brand-new household stamps the starter statuses at the moment they are created. An older record that never stored a time gets one the next time the board is read: the last time that person's record was saved, or the time of that read if nothing earlier was stored. The status on a bar is worked out in the browser from the saved blocks, calendar events, hand-set status, and the phone's own clock, so an open board moves on by itself as blocks start and end. It does not ask the server for other people's edits until it is refreshed.

### Local development

With no Firebase credentials, the process writes `data/household.json` next to `dist/`. Override the path with `DATA_FILE`. That file is gitignored. Photos go in a `household.json.images/` folder beside it, one `{id}.jpg` per person. Run one process so two writers do not overwrite it. Force this mode with `DATA_STORE=file`.

### Cloud Firestore

The same record is stored in Cloud Firestore when any of these is true:

- `DATA_STORE=firestore`
- `FIREBASE_SERVICE_ACCOUNT` is set to the service-account JSON (an environment variable, never a file in git)
- `GOOGLE_APPLICATION_CREDENTIALS` points at a key file outside the repo
- The process is on Cloud Run (`K_SERVICE` is set), using the runtime service account

Firestore keeps `household/meta` (a revision counter), one `people/{id}` document per person, and one `backgrounds/{id}` document for each stored photo, so a photo stays under Firestore's document size limit. `household/release` holds the build number given to each Cloud Run revision. The Cloud Run service account needs `roles/datastore.user` (Cloud Datastore User).

Do not commit a service account key. `service-account*.json` and `*firebase-adminsdk*.json` are gitignored.

## Google sign-in

Each person signs in with their own Gmail account. That sign-in is also the permission for their Google Calendar and for choosing a background from Google Photos. The server stores the refresh token in the household store and does not send it to the browser.

Before that sign-in, the page is only a sign-in screen. It does not load names, status, the day, or backgrounds. One button starts Google sign-in. The visitor does not pick Pat, Sue, Jon, or Sam.

After Google returns, the server matches the account:

- If that Google account is already linked to one person (the Google subject id stored for them), they sign in as that person.
- If it is not linked, it can claim a person only when the email is listed for that person in `HOUSEHOLD_GOOGLE_ACCOUNTS` and that person has no Google account yet.
- Any other Google account gets no session and does not see the board. It cannot replace a person who is already linked.

`HOUSEHOLD_GOOGLE_ACCOUNTS` is the allowlist you set. It is not in this repo. Use the person ids, not the side labels, and the Gmail address for each person:

```
patrick:someone@gmail.com,sue:someone@gmail.com,person-3:someone@gmail.com,person-4:someone@gmail.com
```

`patrick` and `sue` are the first two people. `person-3` and `person-4` are Jon and Sam until they rename themselves. Leave the value empty and nobody new can link. Someone who is already linked can still sign in.

Nothing polls on a timer. The board loads when you open the page. Calendar reloads when you open the page or tap Refresh. A Google Photos pick checks the picker session only while that choice is in progress, and stops when the photo is saved, you tap Cancel, or you leave the page.

### What works before an OAuth client exists

If `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` are unset, Google sign-in, Calendar, and Photos stay off. On your own computer the page says so, and a small menu in that line picks which person this browser is. You can still edit status, presets, colors, and a photo from the phone, and you can paste a secret iCal address. That shortcut is not real authentication.

On Cloud Run (`K_SERVICE` is set) that shortcut is off, even when the OAuth client is missing. The API does not return the household, and the page says sign-in is not set up. Nothing on the board is shown.

`/api/auth/google/start` answers that sign-in is not configured. It does not invent a client id.

### What to create in Google Cloud

In the same Cloud project (or any project you choose), create an OAuth client of type **Web application**. Do not commit the client id or secret.

Authorized redirect URIs:

- `http://localhost:8787/api/auth/google/callback`
- `http://127.0.0.1:8787/api/auth/google/callback`
- `https://<your-cloud-run-host>/api/auth/google/callback`

Scopes to add on the consent screen:

- `openid`
- `email`
- `profile`
- `https://www.googleapis.com/auth/calendar.readonly`
- `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`

Photos uses the [Google Photos Picker API](https://developers.google.com/photos/picker/guides/get-started-picker), not the Library API. Enable the Photos Picker API and the Google Calendar API. Gmail accounts need an external consent screen. Add the four Google accounts as test users until the app is verified. Calendar and Photos scopes may require Google verification before they work for accounts that are not test users.

Set these where the process runs. On Cloud Run, the workflow reads them from GitHub. A deploy stops before it reaches Cloud Run if the OAuth client id, the OAuth client secret, or `SESSION_SECRET` is empty.

| Name | Kind | What to put |
| --- | --- | --- |
| `GOOGLE_OAUTH_CLIENT_ID` | Secret | OAuth web client id |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Secret | OAuth web client secret |
| `SESSION_SECRET` | Secret | A long random string that signs the sign-in cookie |
| `PUBLIC_BASE_URL` | Variable | The origin only, such as `https://<your-cloud-run-host>`, with no path. Must match the redirect URI host. |
| `HOUSEHOLD_GOOGLE_ACCOUNTS` | Secret | Allowlist `personId:email` pairs, comma-separated. Required before the first sign-in can link someone. The deploy requires one entry each for `patrick`, `sue`, `person-3`, and `person-4`, in that order. |

Locally, export the same variables in the shell, or leave the OAuth pair unset and use the browser shortcut. Do not set `K_SERVICE` locally; that is what Cloud Run sets, and it hides the shortcut.

## Your order

A press and hold on your own bar still opens Set Now or Set Next, the same as a tap. If your finger moves before the hold finishes, it stays a normal tap or scroll.

**Edit order** is separate. Tap it, then drag a handle. **Done** leaves that mode. A drag outside Edit order does not reorder the bars, so it does not fight the press-and-hold.

Only you can change your own status and day. Tapping someone else's bar shows what they are doing now and their blocks for today, with no way to edit them; the only thing you can change there is how their background looks on your own board. A browser that has not chosen who it is (local development without Google sign-in) can still set anyone's status.

The order is yours, not the household's. On a browser without Google sign-in it is saved on that device (`localStorage` key `whatsup-viewer-order-v1`, under `device`). After you sign in with Google, the same book keeps an entry for that account, and the server stores it under your Google account id in `viewerOrders`. Other people still see their own order. A reorder does not change the shared status revision.

Open someone else's bar to change how their background looks on your board only. The choices are the same solid colors, custom color, and photo. **Use their background** clears that and shows what they chose. Their saved background does not change, and other people do not see your override unless they set their own. On this browser without Google it is saved per person (`localStorage` key `whatsup-viewer-backgrounds-v1`). With Google it is also stored for that account. A small dot after their name means your override is different from the background they chose.

## Cloud Run

`.github/workflows/deploy.yml` builds and tests on every push to `main`. It deploys only when the repository variable `GCP_PROJECT_ID` is set. Until then the deploy job is skipped. The deploy job runs in the `prod` environment. It uses that environment's `GCP_PROJECT_ID` secret as the project id, and the repository variable when the secret is empty. Nothing in the workflow is a real project id or credential.

The container is the `Dockerfile` in this repo. Cloud Run injects `PORT`. The workflow also sets `DATA_STORE=firestore` and `GOOGLE_CLOUD_PROJECT` from the project id. It passes the environment variables to Cloud Run in a file, so the commas in `HOUSEHOLD_GOOGLE_ACCOUNTS` stay inside that one value. After the deploy it prints the revision, the URL, the version, and whether `/api/household` answers without a sign-in.

Set these in the GitHub repository settings for `patrickhoeffel/whats-up`. Names are placeholders. Use your own project.

This repository uses SHA-256 Git object ids. `actions/checkout` creates a SHA-1 repository, and its fetch then fails with `mismatched algorithms: client sha1; server sha256`. The workflow does not use `actions/checkout`. It runs `git init --object-format=sha256` and fetches the branch itself. It also sets no commit label on the Cloud Run revision, because a SHA-256 id is 64 characters and a label holds 63.

| Name | Kind | What to put |
| --- | --- | --- |
| `GCP_PROJECT_ID` | Variable | Google Cloud project id. It must be set for the deploy job to run. |
| `GCP_PROJECT_ID` | Secret, `prod` environment | The same project id. Used in place of the variable when it is set. |
| `GCP_REGION` | Variable | Cloud Run region, such as `us-central1`. If empty, the workflow uses `us-central1`. |
| `GCP_SERVICE_NAME` | Variable | Cloud Run service name. If empty, the workflow uses `whats-up`. |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Secret | Workload Identity provider resource name |
| `GCP_SERVICE_ACCOUNT` | Secret | Deployer service account email |
| `HOUSEHOLD_GOOGLE_ACCOUNTS` | Secret | The same allowlist as above. The workflow passes it to Cloud Run. |

The deployer service account needs to deploy Cloud Run and act as the runtime service account (typically Cloud Run Admin, Service Account User, and permission to run Cloud Build from source). The workflow uses Workload Identity Federation, not a JSON key stored in GitHub.

`--allow-unauthenticated` stays so a phone can open the URL and reach the sign-in page. Cloud Run IAM is not the lock. The app requires Google sign-in before it returns household data. An account that is not linked, and not on `HOUSEHOLD_GOOGLE_ACCOUNTS`, does not see the board.

In Google Cloud, enable Cloud Run, Cloud Build, Artifact Registry, and Firestore in Native mode before the first deploy.

## Calendar

In a person's setup, open Calendar and paste one Google Calendar secret address in iCal format (`https://calendar.google.com/calendar/ical/...`). The server downloads it. The link is stored only in the household store (the local file or Firestore), not in git, and the API does not send the link back to the phones.

Loaded events are marked Calendar and appear in that person's day. A timed event shows on the bar while it runs, as busy until you pick another availability for it. Change a calendar event's availability from the availability icon while it is Now, from Set Now, by tapping it Later on a swiped bar, or with **Edit** on its row in My day. Its words and times stay the calendar's. The choice stays with that event (same title, start, and end) when the calendar loads again. The **Calendar wins** / **My blocks win** switch decides which shows when an event and one of the person's own blocks overlap.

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
