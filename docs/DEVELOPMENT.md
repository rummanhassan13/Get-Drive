# Development

## Repository layout

| Path | What it is |
|---|---|
| `extension/` | The Chrome extension (WXT + React + Tailwind, Manifest V3) |
| `bench/` | Download-engine benchmarks and the fake cloud server used by end-to-end tests |
| `docs/PLAN.md` | Architecture, tech stack, milestones and status |
| `docs/providers.md` | How each cloud service is read without developer-console apps |

## Build and test

```bash
cd extension
npm install
npm run dev          # Chrome with hot reload
npm test             # unit tests
npm run build        # → .output/chrome-mv3 (load unpacked)
npm run zip          # → .output/get-drive-<version>-chrome.zip
npm run build:e2e    # build with the test-only local "fake cloud" connector
npm run e2e          # end-to-end: real Drive folder + crash/resume test (needs Playwright)
E2E_LINK='<share link>' node test/e2e/live-e2e.mjs   # download any real link, print sizes + SHA-256
```

## Extension layout

- `entrypoints/background.ts`: toolbar button, right-click menu, reopen after a Chrome restart
- `entrypoints/dashboard/`: the app UI (Downloads tab and Test tools tab)
- `src/engine/`: segmented parallel downloader, crash-safe staging (OPFS), copy to destination
- `src/jobs/`: saved jobs (IndexedDB), scheduler, Chrome integration
- `src/providers/`: one file per cloud service
- `test/`: unit tests, saved provider pages, Playwright end-to-end tests

## Test checklist for a real machine

In the **Test tools** tab, use a real share link with the external drive plugged in. When
you're done, press **Copy test report**.

1. Scan the link and run the speed test (1, 4 and 6 connections).
2. Choose a folder on the external drive and run the disk speed test.
3. Run the crash test: force-quit Chrome when told to, reopen it, and check the result.
4. Check logins.

Then, in **Downloads**, download a real folder. While it runs, do each of these once: pull
the network cable for a minute, force-quit Chrome, and unplug and replug the drive.
