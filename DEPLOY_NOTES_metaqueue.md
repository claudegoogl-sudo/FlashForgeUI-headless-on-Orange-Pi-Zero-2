# Library meta OOM fix (deploy notes, 2026-12-20)

## Problem
The service on galvopi crashed with V8 "Reached heap limit" on 2026-12-19 17:51 and 2026-12-20 09:33 CET,
both right after the browser opened the file library (one `GET /api/files/library/<name>/meta` per file,
78 files, 401 MB, largest 27 MB).

Cause (measured on the Pi with the real library, node 20, heap after GC per parsed file):
- The strings that `parseSlicerFile` returns are slices of the whole file text. Each `metaCache` entry kept
  its complete G-code alive. Heap grew by about the file size per cached file: 287 MB after 29 files,
  then OOM at a 300 MB limit. With the values copied: at most 31 MB heap after all 77 parseable files.
- The cache was in memory only, so every restart re-parsed the whole library, all requests at once.

So running the parses one at a time alone did not fix it: the first deploy of the queue + disk cache
crashed the same way at 09:44:49 during my cold test (heap 452 MB). The copy of the values fixed it.

## Change (commit `c2c91b7` on `ui-redesign`, pushed to `mine`)
`src/webui/server/routes/file-library-routes.ts`
- `readMeta` returns a copy of the meta (JSON round trip), so cached values no longer reference the file text.
- Meta parses run through one promise queue (one file at a time). Cache hits answer without the queue.
- The cache is saved to `DATA_DIR/library-meta-cache.json` (keyed by file name, checked against `modified`),
  loaded at startup, updated on upload / rename / delete. Writes go through the same queue (temp file + rename).
- `registerFileLibraryRoutes` has a 5th optional parameter `metaCachePath` (used by the test).

`src/webui/server/routes/file-library-routes.test.ts`
- New test: 5 parallel meta requests never parse in parallel, and a second server on the same cache file
  answers without parsing again.

Checks: `tsc --noEmit` clean, biome clean on both files (one existing `noExplicitAny` warning in the test),
jest 42 suites / 590 tests pass (3 full runs).

Not changed: `parseSlicerFile` still reads the whole file for each uncached file (the library has no
head/tail mode for `parseSlicerFile`). The `/stage` route still parses the whole file once per click.

## Build
```bash
npx pnpm@10.23.0 run build
npx pnpm@10.23.0 exec pkg . --targets node20-linux-arm64 --no-bytecode --public-packages "*" --public \
  --output dist/flashforge-webui-linux-arm64
```
Result: `dist/flashforge-webui-linux-arm64`, 199351068 bytes,
sha256 `b75c0afd11d777b3b19439b2499332d6b1f6a9ccd794698315f30ff537a2251f`.

## Deploy (galvopi, `ssh test@100.69.19.41`)
```bash
ssh test@100.69.19.41 'cd ~/ffwebui && cp -p flashforge-webui.bin flashforge-webui.pre-metaqueue.bin \
  && cp -p flashforge-webui.bin flashforge-webui.metaqueue.bin'
rsync --inplace --no-whole-file --stats dist/flashforge-webui-linux-arm64 \
  test@100.69.19.41:ffwebui/flashforge-webui.metaqueue.bin      # sent 130 MB, matched 69 MB, ~30 s
ssh test@100.69.19.41 'sha256sum ~/ffwebui/flashforge-webui.metaqueue.bin'
# only when GET /api/printer/status shows printerState ready/idle/completed:
ssh test@100.69.19.41 'cd ~/ffwebui && mv -f flashforge-webui.metaqueue.bin flashforge-webui.bin \
  && sudo systemctl restart flashforge-webui'
```
Printer state was `ready` at each restart. The rollback copy is the binary that ran before (built from
`dfd60ab`, sha256 `2b58351876dc8dbfbe537e313b3d197d609513c4998fe99f8f876e62607ae916`).

## Verification (2026-12-20 ~10:00 CET, printer ready)
Each round: login, `GET /api/files/library`, then all 78 `/meta` requests at once; RSS of the main
process sampled once per second with `ps`.

| Round | Result | Wall time | Median / max request | RSS start / peak / end |
|---|---|---|---|---|
| 1 cold: fresh start, cache file deleted | 78 x 200 | 43.6 s | 28.4 s / 43.5 s | 106 / 219 / 152 MB |
| 2 same process (memory cache) | 78 x 200 | 0.9 s | 0.51 s / 0.85 s | 115 / 118 / 117 MB |
| 3 after restart (cache from disk) | 78 x 200 | 1.0 s | 0.61 s / 0.98 s | 115 / 118 / 118 MB |
| 4 second burst after restart | 78 x 200 | 0.8 s | 0.47 s / 0.79 s | 118 / 118 / 111 MB |

- No parse after the restart (no parser warnings in the journal), `library-meta-cache.json` is 242 KB.
- Service active, `NRestarts=0`, no heap errors since the final deploy (09:56). The only OOM in the journal
  after 09:43 is the 09:44:49 crash of the first build described above.
- Nightly restart: `ffwebui-nightly-restart.timer` is enabled, next run Mon 03:00. A manual start of the
  service printed `up 0.0 h, no restart needed` (Result=success). A dry run of the script with the uptime
  check disabled and the restart replaced by a print logged in, read `printer ready` and reached the restart
  step. Timer left unchanged.

Note: the Pi kernel has no memory cgroup controller (`/sys/fs/cgroup/cgroup.controllers` = cpuset cpu io pids,
`MemoryCurrent` is `[not set]`), so `MemoryHigh=380M` / `MemoryMax=480M` in the unit are not enforced.
The limit that hit was the V8 heap limit (about 456 MB).

## Rollback
```bash
ssh test@100.69.19.41 'cd ~/ffwebui && cp -p flashforge-webui.pre-metaqueue.bin flashforge-webui.bin \
  && sudo systemctl restart flashforge-webui'
```
(Restart only when the printer is idle. `data/library-meta-cache.json` can stay; the old build ignores it.)
