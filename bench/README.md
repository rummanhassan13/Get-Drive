# Download-engine benchmark

Stress tests of the planned download engine before the extension is built: chunk size vs.
parallel connections, unreliable networks, and a hard browser kill mid-download.

- `server.mjs` — local file server that imitates a cloud drive: HTTP Range support, total
  bandwidth limit, per-connection speed cap, response delay and random disconnects.
  Every 4 KiB of the file carries a stamp of its own offset, so every byte can be checked.
- `public/engine.js` — prototype engine (runs in a Worker in real Chromium): parallel Range
  requests, writes at exact offsets, resumes from the last byte written, saves progress to
  IndexedDB every 500 ms after flushing the file.
- `run-sweep.mjs` — chunk size × connections across network scenarios.
- `run-crash.mjs` — SIGKILL the whole browser at 50 %, relaunch, resume, verify.

Run: `NODE_PATH=<dir containing playwright> node bench/run-sweep.mjs [fast|throttled|flaky]`
and `node bench/run-crash.mjs`.

## Results (Dec 2026, headless Chromium, 4-core Linux VM)

Throughput in MB/s, with % of the link speed. "dynamic" = download-manager style: one range
per connection, and a finished connection takes over half of the largest remaining range.
**Every run's file was verified byte-for-byte.**

### fast — 60 MB/s link, no per-connection cap, 100 ms response delay (512 MB file)
| conns | 1MB | 4MB | 16MB | 64MB | dynamic |
|---|---|---|---|---|---|
| 1 | 8.9 (15%) | 30.5 (51%) | 48.9 (82%) | 57.0 (95%) | 59.5 (99%) |
| 2 | 17.8 (30%) | 56.5 (94%) | 58.6 (98%) | 59.4 (99%) | 59.5 (99%) |
| 4 | 34.8 (58%) | 59.0 (98%) | 59.6 (99%) | 59.5 (99%) | 59.4 (99%) |
| 6 | 50.8 (85%) | 59.6 (99%) | 59.6 (99%) | 59.6 (99%) | 59.3 (99%) |

### throttled — 20 MB/s link, server caps each connection at 4 MB/s, 200 ms delay (256 MB)
| conns | 1MB | 4MB | 16MB | 64MB | dynamic |
|---|---|---|---|---|---|
| 1 | 2.2 (11%) | 3.3 (17%) | 3.8 (19%) | 4.0 (20%) | 4.0 (20%) |
| 2 | 4.4 (22%) | 6.6 (33%) | 7.6 (38%) | 7.9 (39%) | 8.0 (40%) |
| 4 | 8.7 (43%) | 13.2 (66%) | 15.2 (76%) | 15.8 (79%) | 15.8 (79%) |
| 6 | 12.9 (64%) | 17.7 (88%) | 18.3 (91%) | 15.8 (79%)* | **19.5 (98%)** |

\* 256 MB / 64 MB = only 4 chunks, so 2 of 6 connections sat idle — fixed chunks waste
connections near the end of every file; dynamic splitting doesn't.

### flaky — 12 MB/s link, 5 MB/s per connection, 250 ms delay, random disconnect every ~30 MB per connection (512 MB)
| conns | 4MB | 16MB | 64MB | dynamic |
|---|---|---|---|---|
| 1 | 3.7 (31%) | 4.4 (37%) | 4.5 (38%) | 4.6 (38%) |
| 4 | 11.5 (96%) | 11.8 (99%) | 11.5 (96%) | **11.9 (99%)** |

145 forced disconnects across these runs; 0 bytes downloaded twice; all files intact.

### Crash test — 1 GB file, 4 connections, browser SIGKILLed at 50 %
| write method | data on disk after kill | resumed from | final file |
|---|---|---|---|
| OPFS SyncAccessHandle (in-place) | kept | 512 MB checkpoint | **verified OK** |
| FileSystemWritableFileStream | **0 bytes — everything lost** | (saved progress was a lie) | **corrupt** (523 MB of holes) |

Disk write speed (2 GB): SyncAccessHandle **831 MB/s**, WritableFileStream 325 MB/s.
Re-opening a 2 GB file with `createWritable({keepExistingData:true})` took **6.2 s** — Chrome
copies the whole file each time, so "save and reopen periodically" doesn't scale to 20 GB clips.

## Conclusions for the engine
1. **Tiny chunks are the wrong approach.** Each request pays the full response delay; 1 MB
   chunks waste 40–85 % of the line. Chunk size is not what makes resume work — writing at the
   exact byte offset is. Resume granularity is effectively one byte regardless of chunk size.
2. **Use dynamic splitting with 4–6 connections.** It matched or beat every fixed size in
   every scenario, with the fewest requests and no slow tail. Against a server that throttles
   each connection it is ~5× faster than a single connection.
3. **Write in place to a staging file (OPFS SyncAccessHandle), then move the finished file to
   the user's folder / external drive.** The writable-stream API used for user-picked folders
   stores data in a hidden temp file until it is closed, so a crash loses the whole file.
   (Tested on OPFS; user-picked folders use the same temp-file mechanism — confirm on a real
   Windows PC with an external drive during the first build.)
4. Limits of this test: loopback network over HTTP/1.1. Real providers use HTTP/2/3, where
   parallel requests share one connection; whether parallel ranges speed things up then
   depends on whether the provider throttles per request. Measure on real links on the
   friend's connection.
