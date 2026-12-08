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

Production is a single process: `node dist/server.js`. It listens on `PORT` (Cloud Run sets this; local default is `8787`) and `HOST` (default `0.0.0.0`). The runtime dependency is `firebase-admin`, used only when Firestore is selected.

## Where shared data is stored

Phones share one household record: names, background color or photo, message, interruptibility, presets, the day schedule, and an optional private Google Calendar iCal link. The browser does not keep that record. It only remembers vibrate-on-change and 12-hour or 24-hour time (`localStorage` key `household-device-v1`).

Patrick and Sue start with sample day blocks. The UI labels them Example. They are not from a calendar, and they do not change anyone's status. Person 3 and Person 4 are placeholders. Rename them in the app.

### Local development

With no Firebase credentials, the process writes `data/household.json` next to `dist/`. Override the path with `DATA_FILE`. That file is gitignored. Run one process so two writers do not overwrite it. Force this mode with `DATA_STORE=file`.

### Cloud Firestore

The same record is stored in Cloud Firestore when any of these is true:

- `DATA_STORE=firestore`
- `FIREBASE_SERVICE_ACCOUNT` is set to the service-account JSON (an environment variable, never a file in git)
- `GOOGLE_APPLICATION_CREDENTIALS` points at a key file outside the repo
- The process is on Cloud Run (`K_SERVICE` is set), using the runtime service account

Firestore keeps `household/meta` (a revision counter) and one `people/{id}` document per person, so a photo stays under Firestore's document size limit. The Cloud Run service account needs `roles/datastore.user` (Cloud Datastore User).

Do not commit a service account key. `service-account*.json` and `*firebase-adminsdk*.json` are gitignored.

## Cloud Run

`.github/workflows/deploy.yml` builds and tests on every push to `main`. It deploys only when the repository variable `GCP_PROJECT_ID` is set. Until then the deploy job is skipped. Nothing in the workflow is a real project id or credential.

The container is the `Dockerfile` in this repo. Cloud Run injects `PORT`. The workflow also sets `DATA_STORE=firestore` and `GOOGLE_CLOUD_PROJECT` from `GCP_PROJECT_ID`.

Set these in the GitHub repository settings for `patrickhoeffel/whats-up`. Names are placeholders. Use your own project. Under Settings → Actions → General → Workflow permissions, allow Actions to read repository contents so the checkout step can see this private repo.

| Name | Kind | What to put |
| --- | --- | --- |
| `GCP_PROJECT_ID` | Variable | Google Cloud project id |
| `GCP_REGION` | Variable | Cloud Run region, such as `us-central1`. If empty, the workflow uses `us-central1`. |
| `GCP_SERVICE_NAME` | Variable | Cloud Run service name. If empty, the workflow uses `whats-up`. |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Secret | Workload Identity provider resource name |
| `GCP_SERVICE_ACCOUNT` | Secret | Deployer service account email |

The deployer service account needs to deploy Cloud Run and act as the runtime service account (typically Cloud Run Admin, Service Account User, and permission to run Cloud Build from source). The workflow uses Workload Identity Federation, not a JSON key stored in GitHub.

`--allow-unauthenticated` is set so a phone can open the URL. The app has no login. Anyone with the URL can see and edit the household until you remove that flag or put a login in front of it.

In Google Cloud, enable Cloud Run, Cloud Build, Artifact Registry, and Firestore in Native mode before the first deploy.

## Calendar

In a person's day, open Calendar link and paste one Google Calendar secret address in iCal format (`https://calendar.google.com/calendar/ical/...`). The server downloads it. The link is stored only in the household store (the local file or Firestore), not in git, and the API does not send the link back to the phones.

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
