# Failure reports + live alerts (deploy notes, 2026-12-21)

Branch `failure-reports` (merge of fr-server + fr-ui on ui-redesign a213510), pushed to `mine`. Head ae3dd72.
Spec: ~/Projects/c5-failure-reports/CONTRACT.md. Laptop side and detector: ~/Projects/c5-failure-reports (pickup/, detector/).

## Checks before deploy
type-check clean; jest 46 suites / 610 tests pass. Mock runs (fr-server): 4 prints incl. restart mid-print, auto-pause,
cancel, error -> bundles as specified; RSS median 113 MB, peak 133 MB, V8 heap after GC 25-30 MB; 8.3 h soak heap flat 17 MB.
Not verified before deploy: real go2rtc frames and Moonraker Z inside the service (needs a real print).

## Build
Same commands as DEPLOY_NOTES_metaqueue.md. Result `dist/flashforge-webui-linux-arm64`, 199456767 bytes,
sha256 `ae466d9cd8bf786acc2be37f51c5335f0079fddb085c607c6a29300d0a71410a`.

## Deploy (2026-12-21 01:33 CET, printer ready)
Rollback copy `~/ffwebui/flashforge-webui.pre-failreports.bin` (= b75c0afd, c2c91b7). rsync delta 131 MB sent / 69 MB matched.
After restart: active, RSS 103 MB, new routes answer (capture null, alerts empty, settings autoPause false / 10 min).
New data dirs: `data/print-captures`, `data/failure-reports`, `data/print-alerts-settings.json`.
Temporary RSS logger (until the first real prints are checked): transient `ffwebui-rsswatch.timer` (root, runs as test)
-> `~/ffwebui/rss-watch.log` once a minute. Remove: `sudo systemctl stop ffwebui-rsswatch.timer`.

## Redeploy 2026-12-21 01:47 CET (review fixes f88588b, printer ready)
sha256 `e3252fb7d9a6792a5c51c6095109a4e0c0322b41f645d370ee13716960b445be`, build stamp mxwk02oh, RSS 121 MB after start.
Rollback target unchanged (`flashforge-webui.pre-failreports.bin`).

## Rollback
```bash
ssh test@100.69.19.41 'cd ~/ffwebui && cp -p flashforge-webui.pre-failreports.bin flashforge-webui.bin && sudo systemctl restart flashforge-webui'
```
Only when the printer is idle. The new data dirs can stay; the old build ignores them.
