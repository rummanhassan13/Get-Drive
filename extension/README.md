# Get-Drive extension

Chrome extension (Manifest V3) that downloads whole shared folders at full speed, with
resume, into the same folder structure on a local or external drive.

**Status: milestone 2** — Google Drive + Dropbox. Saved download jobs that survive Chrome
crashes and PC restarts (auto-resume), several files at once with parallel connections,
copy to the chosen drive while downloading, pause / resume / retry, notifications.
Test tools tab from milestone 1. See `../docs/PLAN.md`.

## Using it
1. Click the Get-Drive toolbar icon (or right-click a share link → *Download with Get-Drive*).
2. Paste the link → **Scan folder** → check the tree → **Choose folder** (e.g. a folder for the
   client on the external drive) → **Start download**.
3. Leave the Get-Drive tab open (it's pinned). The PC is kept awake while downloading.
4. If Chrome closes, crashes or the PC restarts, open Chrome again: Get-Drive reopens and
   continues. If Chrome asks again for access to the folder, press **Resume** → **Allow**.
5. If the drive is unplugged the download pauses; plug it back in and press **Resume**.

## Install (no Chrome Web Store, no developer console)
1. Get the built folder: unzip `get-drive-<version>-chrome.zip`, or build it yourself
   (`npm install && npm run build` → `.output/chrome-mv3`).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the unzipped folder.
4. Pin the Get-Drive icon. Click it on any Drive/Dropbox page (or right-click a link →
   *Download with Get-Drive*) to open the dashboard.

To update: replace the folder and press the ↻ reload button on the extension's card.

## Test checklist (for the editor's PC)
In the **Test tools** tab, with a real client link and the external drive plugged in, then
press **Copy test report** and send the text back:
1. **Scan** the link, **Run speed test** (1 / 4 / 6 connections).
2. **Choose folder** on the external drive → **Test disk speed**.
3. **Start crash test** → force-quit Chrome as instructed → reopen → **Check result**.
4. **Check logins.**

Then in **Downloads**: download a real folder, and during it pull the network cable for a
minute, force-quit Chrome once, and unplug/replug the drive once. Every file should end up
on the drive, in the same folders as the share.

## Development
```
npm install
npm run dev        # Chrome with hot reload
npm test           # unit tests (engine, providers against saved pages, paths)
npm run build
npm run build && npm run build:e2e
npm run e2e        # real extension in Chromium: public Drive folder + crash/resume test (needs playwright)
```

Layout:
- `entrypoints/background.ts` — opens the dashboard (toolbar button, right-click menu)
- `entrypoints/dashboard/` — the app UI (React + Tailwind)
- `src/engine/` — segmented downloader, OPFS staging, copy to destination, worker
- `src/jobs/` — saved jobs (Dexie), scheduler (`runner.ts`), controller (Chrome glue)
- `src/providers/` — one file per service (`gdrive.ts`, `dropbox.ts`; `testcloud.ts` is e2e-only)
- `test/` — Vitest unit tests, saved provider pages, Playwright end-to-end test
