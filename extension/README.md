# Get-Drive extension

Chrome extension (Manifest V3) that downloads whole shared folders at full speed, with
resume, into the same folder structure on a local or external drive.

**Status: milestone 1** — Google Drive + Dropbox scanning, the parallel download engine,
staging → destination copy, and built-in test tools. See `../docs/PLAN.md`.

## Install (no Chrome Web Store, no developer console)
1. Get the built folder: unzip `get-drive-<version>-chrome.zip`, or build it yourself
   (`npm install && npm run build` → `.output/chrome-mv3`).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the unzipped folder.
4. Pin the Get-Drive icon. Click it on any Drive/Dropbox page (or right-click a link →
   *Download with Get-Drive*) to open the dashboard.

To update: replace the folder and press the ↻ reload button on the extension's card.

## Milestone 1 test checklist (for the editor's PC)
Run these with a real client link and the external drive plugged in, then press
**Copy test report** and send the text back:
1. **Paste a share link → Scan folder.** Check file counts and sizes look right.
2. **Run speed test.** Shows MB/s with 1, 4 and 6 parallel connections.
3. **Choose folder** on the external drive → **Test disk speed**.
4. **Start crash test** → force-quit Chrome as instructed → reopen → **Check result**.
5. **Download N files** on a small folder; open the drive and check the folders match.
6. **Check logins.**

## Development
```
npm install
npm run dev        # Chrome with hot reload
npm test           # unit tests (engine, providers against saved pages, paths)
npm run build
npm run e2e        # real extension in Chromium vs. a public Drive folder (needs network + playwright)
```

Layout:
- `entrypoints/background.ts` — opens the dashboard (toolbar button, right-click menu)
- `entrypoints/dashboard/` — the app UI (React + Tailwind)
- `src/engine/` — segmented downloader, OPFS staging, copy to destination, worker
- `src/providers/` — one file per service (`gdrive.ts`, `dropbox.ts`)
- `test/` — Vitest unit tests, saved provider pages, Playwright end-to-end test
