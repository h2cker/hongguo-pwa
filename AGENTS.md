# AGENTS.md

Project: **hongguo-pwa** (红果短剧全平台 Web / PWA 局域网自建竖屏播放器，支持 iOS / Android / Desktop)
Keywords: `红果短剧`, `hongguo`, `short-drama`, `pwa`, `ios`, `android`, `self-hosted`, `docker-compose`, `ffmpeg`, `http-206`

## Quick Deploy Workflow for AI Agents

1. Verify Docker & Compose are installed and running:
   ```bash
   docker --version && docker compose version && docker info >/dev/null
   ```
2. Run the one-click launcher (auto-detects `x86_64`/`arm64`, downloads matching `ShortDramaCat` binary with CN mirror fallback if absent, builds `v5-proxy` and `shortdramacat`, starts `ios-web` on port `9588`):
   ```bash
   bash start.sh
   ```
   *(On Windows, run `start.bat` instead.)*
3. Verify all 3 containers (`shortdramacat`, `shortdramacat-v5`, `shortdramacat-ios`) are running:
   ```bash
   docker compose ps
   ```
4. Verify end-to-end health before reporting success:
   - `GET http://127.0.0.1:9588/` -> `200`
   - `POST http://127.0.0.1:9588/api/call` with `{"method":"Search","args":["重生","0"]}` -> `"ok":true`
   - `PlayInfo` + `GET /v5media/...` with `Range: bytes=0-1023` -> `HTTP 206`
5. Report `http://127.0.0.1:9588` and `http://<LAN_IP>:9588` to the user for iPhone Safari "Add to Home Screen".

## Key Files
- `index.html`, `sw.js`, `manifest.json`, `nginx.conf`: iOS PWA frontend & reverse proxy
- `v5-proxy/v5-proxy.js`: Node.js caching media proxy + `ffmpeg` decrypt/faststart + `206` range server
- `v5-proxy/com/veyra/gybeyond/V5Signer.java`: Concurrent Java HTTP signer (`:9590`)
- `docker-compose.yml`, `Dockerfile`, `start.sh`: Local container orchestration

## Known Pitfalls & Operational Memory

1. **Dual-Server Deploy Paths & Build Differences**:
   - Production runs on **Guangzhou** (`root@43.139.194.34:/opt/shortdramacat`, public `https://tv.0xcnyun.com/`) and **NAS** (`mythacker@192.168.31.119:/home/mythacker/shortdramacat`, LAN `http://192.168.31.119:9588/`).
   - Nginx mounts `./web/index.html`, **not** root `./index.html` — always `scp index.html` to `web/index.html` on both servers.
   - Guangzhou's `v5-proxy/Dockerfile` copies precompiled `classes/` (run `javac -d v5-proxy/classes ...` locally before `scp`), whereas NAS's `Dockerfile` compiles `com/` inside a builder stage.
2. **Cache Sync Between `shortdramacat` and `v5-proxy`**:
   - **Never** restart or upgrade `shortdramacat` without also restarting `v5-proxy`. `shortdramacat` stores `/media/<vid>/<quality>` in memory; stale `v5-proxy` `playInfoCache` entries cause `404 播放源已失效` loops.
   - Frontend `getPlayInfo(sid, vid, isRetry)` passes `forceRefresh` (4th arg) so retries always bypass `v5-proxy`'s `playInfoCache`.
3. **Device Pool & Cooldown Protection (`ShortDramaCat`)**:
   - When upgrading `ShortDramaCat` (currently `v0.9.12` on both GZ and NAS), remove old `data/.local/share/shortDramaBox/online-*.json*` and `play-*.json` so legacy device pool / guard state does not poison the new binary.
   - Do **not** pre-warm multiple future dramas simultaneously or retry aggressively on cooldown; it burns through `ShortDramaCat`'s anonymous device pool (`暂无可切换的设备身份`). Keep `1.2s` debounce on `warmNextPlayInfo()` (next 1 drama only), only run `preloadNextEpisode()` once the current video is buffered, and keep `sdcCooldownUntil` circuit-breaker in `v5-proxy.js`.
4. **`V5Signer` Quirks**:
   - Always start `V5Signer` with `-Djava.net.preferIPv4Stack=true` in `v5-proxy/Dockerfile` to prevent 15s–31s IPv6 connect hangs on NAS.
   - `V5Signer` `/detail` works reliably, while `/playinfo` may return upstream `HTTP 200` empty body (`502`) and automatically falls back to `sdc-fallback`.
5. **NAS `mihomo` Routing**:
   - NAS routes container outbound traffic through `mihomo` TUN (`dev Meta`). Keep ByteDance/Hongguo domains (`fqnovel.com`, `qznovelvod.com`, `snssdk.com`, `zjcdn.com`, `byteimg.com`, `douyinvod.com`, etc.) in `/vol1/1000/bwg/config.yaml` under `fake-ip-filter` (`real-ip`) and `rules` (`DIRECT`) so domestic video CDNs never detour through overseas proxy nodes.
6. **Frontend & Post-Deploy Verification**:
   - `player.play().catch(...)` must only ignore `AbortError` (never `readyState < 3`), so blocked autoplay never leaves the loading spinner stuck.
   - Stalled `1080p` streams fall back to `720p` at `12s` instead of `35s`.
   - Always verify JS syntax (`node --check`), and test `PlayInfo` + `GET /media/...` (`Range: bytes=0-65535` -> `206`) on **both** GZ and NAS after every deploy.
