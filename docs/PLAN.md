# Get-Drive — build plan

A Chrome extension that takes a share link (Google Drive, Dropbox, OneDrive, WeTransfer,
TeraBox), lists every folder and file, and downloads everything at full line speed into the
same folder structure on a local or external drive — surviving network drops, crashes and
reboots without re-downloading anything.

Phase 1 user: one video editor, installed as an unpacked extension. Later: sold publicly.

---

## 1. Decisions already backed by tests (see `bench/README.md`)

| Decision | Evidence |
|---|---|
| Parallel Range requests with **dynamic splitting**, 4–6 connections per file | 98–99 % of line speed in every scenario; ~5× a single connection when the server throttles per connection |
| **No tiny chunks** — resume is byte-exact, independent of chunk size | 1 MB chunks wasted 40–85 % of the line |
| **Stage in OPFS with SyncAccessHandle**, then copy finished files to the chosen folder | Browser SIGKILL at 50 %: staging kept everything; writing directly to a picked folder lost 100 % |
| Progress checkpoint = snapshot → flush → persist, every 500 ms | Resume after kill verified byte-perfect |

### Why the copy step doesn't add hours
The copy is **pipelined**: as soon as file #1 finishes downloading, it is copied to the
destination while files #2–#4 keep downloading. An external USB HDD writes ~100–150 MB/s; a
100 Mbps connection delivers ~12 MB/s, so the copier is idle most of the time. Total time ≈
download time + copying the **last** file only (a 20 GB clip ≈ 3 min).

Example: 500 GB at 100 Mbps ≈ 11.5 h download; the copy adds minutes, not hours.

Verification is folded into the copy: the staged file is read **once**, feeding both the
checksum and the destination writer. On a mismatch the destination write is aborted (no
corrupt file is ever left behind) and the file is re-downloaded.

---

## 2. Tech stack

| Layer | Choice | Why |
|---|---|---|
| Extension platform | **Chrome Manifest V3** | Required for Chrome; also runs on Edge, Brave, Opera unchanged |
| Language | **TypeScript** (strict) | Engine and adapters have lots of byte/offset logic — types catch mistakes |
| Extension framework / build | **WXT** (Vite-based) | MV3 manifest generation, hot reload, multiple entrypoints, zips for store later |
| UI | **React + Tailwind CSS** | Fast to build the dashboard; easy to hire for later |
| Local database | **Dexie.js** (IndexedDB) | Job + file + segment state that survives crashes |
| Hashing | **hash-wasm** | Streaming MD5 / SHA-256 at hundreds of MB/s (Drive gives MD5, Dropbox a SHA-256 block hash, OneDrive QuickXorHash — small custom impl) |
| Unit tests | **Vitest** | Engine split logic, adapters against saved HTML/JSON fixtures |
| End-to-end tests | **Playwright** + the existing `bench/` fault-injecting server | Loads the real extension, kills the browser mid-download, verifies bytes |
| Lint/format | ESLint + Prettier | — |

No backend server in phase 1. Everything runs on the user's machine.

---

## 3. Architecture

```
 ┌─────────── Chrome ───────────────────────────────────────────────────────────┐
 │  Popup / content scripts          Background service worker                  │
 │  - detect share link in tab       - toolbar badge, notifications              │
 │  - "Add to Get-Drive"             - opens dashboard, keeps PC awake           │
 │            │                        (chrome.power)                            │
 │            ▼                                                                  │
 │  Dashboard tab (extension page, pinned) ── the app the user sees              │
 │   ├─ Folder tree + counts/sizes, job list, progress, speed, ETA, report        │
 │   ├─ Scanner: provider adapter → full file list → Dexie                       │
 │   └─ spawns ▼                                                                 │
 │  Engine worker                                                                │
 │   ├─ Scheduler: global connection budget, files in flight, staging-space cap  │
 │   ├─ Downloader: dynamic-split Range requests → OPFS (SyncAccessHandle)       │
 │   ├─ Checkpointer: flush + save segment state every 500 ms                    │
 │   └─ Finisher: read staged file once → hash + write to destination → delete   │
 └──────────────────────────────────────────────────────────────────────────────┘
          │ fetch (link-only, or with the user's own login cookies)
          ▼
 Google Drive · Dropbox · OneDrive · WeTransfer · TeraBox
          │
          ▼
 Destination folder picked by user (external HDD / local disk), same tree as the share
```

Notes
- The MV3 service worker is shut down when idle, so it cannot host long downloads; the
  engine lives in a worker owned by the dashboard tab. Closing that tab pauses; reopening resumes.
- Some providers need `Origin`/`Referer` headers that `fetch` can't set — handled with
  `declarativeNetRequest` header rules scoped to those hosts.
- The destination folder handle is stored in IndexedDB. After a browser restart Chrome needs
  one click ("Resume") to re-grant access to it.

### Provider adapter interface
Every service is a small, swappable module (they all use undocumented endpoints and *will*
break occasionally — a fix should touch one file):

```ts
interface ProviderAdapter {
  id: 'gdrive' | 'dropbox' | 'onedrive' | 'wetransfer' | 'terabox';
  matches(url: string): boolean;
  scan(shareUrl: string, onProgress: (n: number) => void): AsyncIterable<RemoteFile>;
  resolve(file: RemoteFile): Promise<{ url: string; expiresAt?: number }>; // fresh direct link
  needsLogin?(): Promise<boolean>;
}
interface RemoteFile {
  remoteId: string; relPath: string;           // "Haldi/Cam A/C0001.MP4"
  size?: number;                               // probed with Range: bytes=0-0 if missing
  checksum?: { type: 'md5' | 'dropbox' | 'quickxor' | 'sha1'; value: string };
}
```
The engine re-calls `resolve()` on 401/403/410 or when `expiresAt` passes (OneDrive ~1 h,
WeTransfer short, TeraBox ~8 h), and honours 429 `Retry-After`.

### Data model (Dexie)
- **Job** — id, provider, shareUrl, title, destination handle, status, totals, createdAt
- **File** — jobId, remoteId, relPath, size, checksum, status
  (`queued → downloading → finishing → done | failed | skipped`), bytesDone,
  segments `[{start, pos, end}]`, attempts, lastError
- **Settings** — connections per file (default 6), files in parallel (default 3),
  staging space reserve, skip patterns (e.g. `.THM`, `.XML`)

### Scheduler rules
- Global connection budget (~8–12). Big files get dynamic-split connections; small files
  run several at once with one connection each.
- In-flight staged bytes never exceed free OPFS space minus a reserve (checked with
  `navigator.storage.estimate()`), so the system drive can't fill up.
- One copy to the destination at a time (sequential writes suit HDDs).
- Destination unplugged → finished files wait in staging, job shows "Reconnect drive".
- Re-scan of the same link → only new/changed files are queued (match by relPath + size + checksum).

### File-system hygiene
Windows-illegal characters replaced, reserved names (`CON`, `NUL`…) renamed, duplicate
names in one folder → `name (2).ext`, very long paths shortened, Google Docs/Sheets exported
or skipped (setting).

---

## 4. Milestones

| # | Milestone | Output | Rough size |
|---|---|---|---|
| M0 | Engine benchmark | `bench/` — done | ✅ |
| M1 | **Spike on real machine** — built, see status below | WXT skeleton; confirm (a) extension fetches carry login cookies, (b) staging → external drive copy + crash test on Windows, (c) real Drive & Dropbox links: listing + parallel speed on the editor's line. Built-in "test this link" tool | 2–3 days |
| M2 | **MVP: Drive + Dropbox** — built, see status below | Dashboard, scan tree, queue, dynamic-split engine, crash-safe resume, verify+copy, final report, keep-awake. Used on one real wedding job | ~2 weeks |
| M3 | More providers | WeTransfer, OneDrive (personal + business), TeraBox | ~1 week each, TeraBox most effort |
| M4 | Polish | Re-sync, skip patterns, multiple jobs, notifications, settings, log export for bug reports | ~1 week |
| M5 | Productise (later) | Official APIs + Google OAuth verification, licensing/payments, Chrome Web Store + Edge listing, privacy policy, opt-in error reporting | — |

## 5. Testing strategy
- **Unit:** splitter/scheduler maths, path sanitising, each adapter against saved fixtures.
- **E2E (CI):** real extension in Playwright against `bench/server.mjs` with drops, throttling
  and a mid-download browser kill; every byte verified.
- **Manual checklist per release:** Windows + external HDD, unplug drive mid-copy, pull network
  cable, reboot mid-job, 20 GB+ single file, 1,000+ small files.

## 6. Delivery & updates
- Phase 1: zip → "Load unpacked" in `chrome://extensions` (Developer mode). Updates = replace
  folder + click reload (unpacked extensions don't auto-update).
- Option: an **unlisted** Chrome Web Store listing (one-time $5 developer fee) gives automatic
  updates without being publicly searchable.

## 7. Known risks
| Risk | Mitigation |
|---|---|
| Provider changes its site, adapter breaks | One-file adapters, fixture tests, "test this link" tool to diagnose fast |
| Real providers use HTTP/2/3; parallel ranges may share one connection | Measured in M1; engine falls back to more files in parallel if segments don't help |
| Provider-side limits (Dropbox 20 GB/day on sharer's free plan, Drive "too many downloads", TeraBox free speed) | Detect and show a clear message + auto-retry later; never try to bypass |
| System drive low on space for staging | Staging cap + warning before start |
| Dashboard tab closed | Pause/resume cleanly; M4: explore offscreen document so it runs without a visible tab |

---

## Status log

### M1 — built (Dec 2026)
- `extension/`: WXT + React + Tailwind MV3 extension, loads unpacked.
- Providers: Google Drive (verified live: listing, nested folders, Range downloads) and
  Dropbox (format from cyberdrop-dl's source, unit-tested with mocks — **needs one real link**).
- Engine: dynamic-split parallel downloader in a worker → OPFS staging (in-place, crash-safe)
  → one-pass copy into the chosen folder. 32 unit tests (drops, expired links, resume,
  checkpoint safety, abort, no-Range servers).
- End-to-end (`npm run e2e`): real extension in Chromium scanned a public Drive folder
  (5 folders, 6 files), downloaded all files byte-identical, recreated empty folders,
  and skipped everything on a second run.
- Dashboard test tools: link scan, speed test (1/4/6 connections), disk speed, crash test,
  login check, full test download, copyable report.

Still to confirm on the editor's Windows PC (that's what the test tools are for):
real-link speeds with parallel connections, external-drive copy speed, crash survival on a
user-picked folder, Dropbox listing on a real link, Drive files > 100 MB (virus-scan page).

### M2 — built (Dec 2026)
- **Saved download jobs** (IndexedDB via Dexie): every file's state and byte-level progress is
  stored, so nothing is lost when Chrome closes, crashes or the PC restarts.
- **Scheduler** (`src/jobs/runner.ts`): 3 files at once × 4 connections each (small files use 1),
  finished files copied to the drive one at a time *while* others download, staging-space guard,
  per-file retries with back-off (10 s → 15 min), then "failed" with the reason.
- **Survives outages**: while the computer is offline the engine waits instead of failing.
- **Unplugged drive**: the job pauses with "Check the drive is connected, then press Resume";
  downloaded data stays safe in staging.
- **Copy is atomic**: written as `name.getdrive-part`, renamed only when complete.
- **Auto-resume**: when Chrome starts again the dashboard reopens by itself and continues
  (if the folder permission is still granted; otherwise one "Resume" click).
- **Single-runner lock** so two dashboard tabs can't download the same job twice.
- UI: Downloads tab (new download → choose folder → start; job list with progress, speed,
  time left, active files, failed files, Pause / Resume / Retry failed / Remove), toolbar badge
  with %, desktop notification when done. M1 checks moved to a "Test tools" tab.
- Tests: 43 unit tests (10 new for the scheduler: crash recovery, pause/resume, skip existing,
  retries, unplugged drive, low disk space, real IndexedDB) and 2 end-to-end tests:
  - real Google Drive folder → job → byte-identical files; second job skips all;
  - 670 MB fake-cloud job with random disconnects: Pause/Resume clicked, Chrome **SIGKILLed at
    40 %**, relaunched → dashboard reopened and finished by itself; every byte verified,
    names sanitised, empty folders created, no leftovers, only ~1 % downloaded twice.

Not done in M2 (planned for M4): choosing only some folders, skip patterns (.THM/.XML),
re-sync, settings screen, several jobs running at once (jobs run one at a time).

### M3 (part 1): WeTransfer, built (Dec 2026)
- `src/providers/wetransfer.ts`: `we.tl` short links and `wetransfer.com/downloads/…` links
  (including email-recipient links). Lists via `prepare-download`; downloads each file
  separately (`intent: single_file`) so every file can resume. The zip option is never used.
  Folder uploads (`/` in names) are rebuilt as folders.
- Verified live: the built extension calls WeTransfer's real API without CORS or Origin
  problems and shows a clear message for expired or invalid links. Not yet verified with a
  real, live transfer: whether the signed download links accept Range requests, and whether
  they always stay on `*.wetransfer.com` / `*.wetransfer.net` hosts.
- OneDrive and TeraBox remain.

### M3 (part 2): OneDrive, SharePoint and TeraBox, built (Dec 2026)
- `src/providers/onedrive.ts`, one adapter for both kinds of OneDrive link:
  - **Personal** (`1drv.ms`, `onedrive.live.com`, old `s!` and new `/c/` links) uses the
    anonymous "Badger" token from OneDrive's own web viewer, the share API, paged children, and
    `@content.downloadUrl` (Range OK, refreshed per file).
  - **Business / SharePoint** (`*.sharepoint.com`, `:f:/g/`, `:f:/s/`, `:f:/r/` links) opens the
    link to get the guest cookie, lists with `GetFolderByServerRelativePath`, and downloads via
    `download.aspx?UniqueId=` (Range OK). It skips the library's hidden `Forms` folder and gives
    clear messages for password, expired and sign-in-only links.
- **Verified live:** the built extension downloaded a public OneDrive folder (7 files, 168 MB,
  nested) and a public university SharePoint folder (255 MB, three levels deep). Every file was
  byte-identical to an independent direct download.
- `src/providers/terabox.ts`: works from the user's own TeraBox login (the `ndus` cookie, found
  on whichever TeraBox domain they're signed in to).
  - Flow: share page → `jsToken` → `shorturlinfo` → paged `share/list` (root and subfolders) →
    per-file `dlink` (fallback `share/download`) → signed CDN link with Range support.
  - Error codes map to plain messages (password, human-check wall, removed link, not signed in).
  - **Verified live:** the listing flow (anonymous). **Not verified:** downloading. That needs a
    signed-in account, so test it on the real machine.
  - TeraBox throttles free accounts on its servers; we don't try to bypass that.
- Unit tests: 62 total, adding tests for OneDrive personal, SharePoint and TeraBox. The existing
  crash/resume and Drive end-to-end tests still pass.
