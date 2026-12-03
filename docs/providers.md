# Provider access notes (no developer-console apps)

Researched Dec 2026. The extension works from the share link alone, plus the user's normal
logged-in browser session where a provider requires it. Nobody registers an OAuth app.
Every endpoint below is **undocumented**, so each provider is a swappable adapter that
re-resolves expired download URLs and backs off on HTTP 429.

Legend: **[tested]** = live anonymous test on a public link · **[source]** = read in a
maintained tool's code / official docs · **[unverified]** = community reports / inference.

| Provider | List folder | Per-file URL | Range (resume/parallel) | Login needed | Fragility |
|---|---|---|---|---|---|
| Google Drive | `embeddedfolderview?id=` (HTML, recurse yourself; no sizes) | `drive.usercontent.google.com/download?id=&export=download&confirm=t` | yes [tested] | no for public links; session helps with quota | medium |
| OneDrive personal | badger token → `my.microsoftpersonalcontent.com/_api/v2.0/shares/u!…` | `@content.downloadUrl` | yes [tested] | no | high |
| OneDrive Business / SharePoint | guest `FedAuth` cookie + `_api/web/GetFolderByServerRelativePath` | `_layouts/15/download.aspx?UniqueId=` | yes [tested] | guest cookie from opening link | medium |
| Dropbox | `POST /list_shared_link_folder_entries` (paged) | entry `href` + `dl=1` → `*.dl.dropboxusercontent.com` | yes [tested] | no | medium |
| TeraBox | `/api/shorturlinfo` + `/share/list` | `/share/download` → `dlink` (~8 h) | yes [source] | **yes** (logged-in session) | very high |
| WeTransfer | `POST /api/v4/transfers/<id>/prepare-download` | `POST …/download` `intent: single_file` → signed `direct_link` | single files resumable [source] | no | medium |

## Google Drive
- Listing: `GET https://drive.google.com/embeddedfolderview?id=<folderId>` — what gdown v6 uses.
  Files appear as `/file/d/<id>/view`, subfolders as `/drive/folders/<id>`. Returned all 100
  items of a 100-item test folder [tested]; cap above that unknown.
  The normal folder page (`window['_DRIVE_ivd']`) has sizes but caps at 50 items [tested].
- Sizes: `Range: bytes=0-0` probe on the download URL, read `Content-Range` [tested].
- Download URL returns 206 + `accept-ranges: bytes` [tested]; not pre-signed, so it lives as
  long as the share. Big files show a virus-scan interstitial; `confirm=t` skips it per
  reports, otherwise submit the page's `#download-form` fields (`id, export, confirm, uuid`).
- Gotchas: "Too many users have downloaded" 24 h block on popular files (a signed-in session
  usually gets past it); older links may need `resourcekey` [unverified].

## OneDrive personal
- Since ~Feb 2025 anonymous `api.onedrive.com/v1.0/shares/u!…` fails for migrated accounts.
- Workaround used by onedrivedl / cyberdrop-dl: `POST https://api-badgerp.svc.ms/v1.0/token`
  (header `AppId: 1141147648`, body `{"appId":"5cbed6ac-a083-4e14-b191-b4ba07653de2"}`), then
  `GET https://my.microsoftpersonalcontent.com/_api/v2.0/shares/u!<base64url(link)>/driveitem`
  with `Authorization: Badger <token>` and `Prefer: autoredeem`. Children via
  `/drives/{driveId}/items/{id}/children`, follow `@odata.nextLink`.
- `@content.downloadUrl` is pre-authenticated, ~1 h lifetime, supports Range.

## OneDrive for Business / SharePoint
- Opening an "Anyone" link sets a guest `FedAuth` cookie and redirects to a page whose `id=`
  is the folder's server path [tested]. With the cookie, `GET <web>/_api/web/
  GetFolderByServerRelativePath(decodedurl='…')?$expand=Folders,Files` lists it, and
  `<web>/_layouts/15/download.aspx?UniqueId=<id>` returns 206 for Range requests [tested].
  `/_api/v2.0/shares/…` is refused for guests [tested]. Password pages contain `txtPassword`. Tenants may disable/expire links or block
  downloads; expect 429 + `Retry-After`. Best done from a content script in the share page.

## Dropbox
- `POST https://www.dropbox.com/list_shared_link_folder_entries` form: `is_xhr=true`,
  `t=<"t" cookie>`, `link_key`, `secure_hash`, `rlkey` (from `/scl/fo/<link_key>/<secure_hash>?rlkey=`),
  `sub_path`, `link_type=s`. Paged via `has_more_entries` / `next_request_voucher`. Entries
  include `bytes`, `filename`, `href` [tested].
- Per-file `href` with `dl=1` → 302 to `*.dl.dropboxusercontent.com/cd/0/inline/…`, 206 +
  ETag [tested]. Temporary — re-resolve on expiry.
- Avoid folder `dl=1` zip: fails over 250 GB / 10,000 files and cannot resume.
- Bandwidth is charged to the *sharer*: 20 GB/day on Basic, then the link pauses 24 h.

## TeraBox
- Without the share page's cookies and `jsToken`, `shorturlinfo` / `share/list` return 400210 /
  400141 (verification) [tested]. With them, listing works anonymously [tested].
- `GET /sharing/link?surl=` (sets cookies; scrape `jsToken` from `fn%28%22<hex>%22%29`) → `/api/shorturlinfo`
  (`shareid, uk, sign, timestamp`) → `/share/list?dir=` (100/page, works anonymously).
- `/share/download?fid_list=` returns `dlink` only for logged-in sessions (`ndus` cookie).
  Errors: `-6 / 4000020 / 400141` stale tokens, `400210` verification wall.
- Free accounts are heavily speed-throttled server-side (one review: 5 GB ≈ 41 min free vs
  ≈ 7 min Premium). We do not try to bypass this. Many mirror domains.

## WeTransfer
- `POST /api/v4/transfers/<id>/prepare-download` `{security_hash, recipient_id?}` with the
  page's `X-CSRF-Token` → `items[]` (`id, name, size`); `name` may contain `/` → rebuild folders.
- `POST /api/v4/transfers/<id>/download` `{"intent":"single_file","file_ids":[id],"security_hash"}`
  → short-lived signed `direct_link`. `entire_transfer` gives a non-resumable zip — avoid.
- Free transfers expire (≤ 3 days).
