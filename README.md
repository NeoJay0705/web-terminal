# web-terminal

單一使用者的小型服務：讓你在瀏覽器（電腦或手機）使用家裡機器上既有的 tmux session，
只能經由 Tailscale 連線，並強制後量子（post-quantum）保護。

- Go 單一執行檔（前端以 `go:embed` 打包），一般使用者身分執行，不需要 root。
- 每個瀏覽器分頁 = 一個 `tmux attach`；斷線後 session 仍保留，可從家裡的終端機同時使用同一個 session。
- 前端：xterm.js、手機按鍵列與輸入框（可打中文）、歷史檢視（純文字，可選取複製）、自動重連。

## 前置條件

1. 已安裝並登入 Tailscale（各裝置 ≥ 1.106），tailnet 已啟用 **MagicDNS** 與 **HTTPS 憑證**。
2. 讓一般使用者可向 tailscaled 取得憑證：在 `/etc/default/tailscaled` 加入

   ```
   TS_PERMIT_CERT_UID=<你的 uid>
   ```

   然後 `sudo systemctl restart tailscaled`。（`id -u` 可查 uid；這只開放取憑證，不給 operator 權限。）
3. `~/.tmux.conf` 加入 `set -g history-limit 10000`；tmux 已在執行時執行 `tmux source-file ~/.tmux.conf`
   （只對之後新建的 session 生效，「歷史」最多 10000 行）。
4. 需要 Go（建置用）與 tmux。

## 建置與使用

```sh
go build -o web-terminal ./cmd/web-terminal

./web-terminal passwd              # 設定 / 變更網頁密碼（至少 12 字元；變更後所有已登入裝置失效）
./web-terminal serve [--port 8443] # 前景執行；Ctrl+C 結束
```

瀏覽器開啟 `https://<machine>.<tailnet>.ts.net:8443`（`<machine>.<tailnet>.ts.net` 為本機的 MagicDNS 名稱），輸入密碼。
登入後該裝置記住 30 天。

其他旗標：`--tailscaled-socket <path>`（預設 `/run/tailscale/tailscaled.sock`）、`--tmux-socket <name>`
（預設使用 tmux 預設 socket，與家裡共用；測試時用來隔離）。
密碼與登入狀態存放於 `$XDG_CONFIG_HOME/web-terminal`（預設 `~/.config/web-terminal`，權限 0700 / 0600）。

## 標題列的後量子標記

| 標記 | 意義 |
|---|---|
| `PQ-TLS` | 這條 TLS 連線的金鑰交換是 ML-KEM 混合群組（瀏覽器與伺服器之間的後量子保護） |
| `PQ-TS` | 這條 TLS 使用一般金鑰交換，但 Tailscale 的 WireGuard 隧道目前是後量子混合（`Protocol=wg-v1-ts-pqh-v1`） |

伺服器在 TLS 握手階段判定：若對端目前的 WireGuard 隧道已是後量子 → 一般 TLS 1.3；
否則 TLS 1.3 只允許 ML-KEM 混合群組，不支援的客戶端握手失敗（前端會顯示「無法連線（網路中斷或安全檢查未通過）」並持續重試）。
無法確認時一律拒絕。

## 操作說明（輸入與捲動）

- **Shift+Enter**：送出 Ctrl+J（`\n`）— 在 pi 等程式內為換行，在 bash 與一般 Enter 相同，raw 模式程式會收到 Ctrl+J。
- **即時捲動**：在終端機上用滾輪（電腦）或單指上下滑動（手機），只會轉發給已啟用 SGR 滑鼠回報的程式（例如 pi 全螢幕介面）；一般 shell 不會動作，查看捲回內容請用標題列的「歷史」。
  - pane 處於 tmux 捲動模式（copy-mode）時不會受影響。
  - 因為操作的是同一個程式，捲動位置在所有連到該 session 的裝置上共享。
- **手機按鍵列與輸入框**（觸控裝置顯示）：
  - 按鍵列共 14 鍵：`Esc`、`Tab`、`↑`、`↓`、`←`、`→`、`⏎`、`^C`、`|`、`~`、`/`、`-`、`PgUp`、`PgDn`。
  - 輸入框內按 Enter 為換行，點「送出」才會送出（不含 Enter）；輸入框空白時點「送出」= 送出 Enter。

## iPhone「加入主畫面」

以 Chrome（或 Safari）開啟網址 → 分享 → 「加入主畫面」。之後從主畫面圖示開啟即為全螢幕（standalone）。

## 測試

```sh
go test ./...                 # Go 單元 / 整合測試（隔離的 tmux socket 與假 tailscaled）
node --test web/test/         # 前端單元測試

# 端對端（V9 / V9b）：真實執行檔 + 真實 Chromium（Playwright 1.58.0，需本機已有對應的 Chromium 修訂版 1208）
cd e2e && npm ci && npx playwright test
```

e2e 需要：本機在 tailnet 上且 `tailscale` CLI 可用、已設定 `TS_PERMIT_CERT_UID`、有 `go` 與 `tmux`。
它會自行建置執行檔，以隨機 `--tmux-socket`、暫存的 `TMUX_TMPDIR` / `XDG_CONFIG_HOME`、執行時產生的密碼與 `tailscale status --json`
取得的 MagicDNS 名稱啟動伺服器，結束後清除；不會碰你的預設 tmux socket 與真實設定目錄。
若 Playwright 找不到瀏覽器，可執行 `npx playwright install chromium`（會下載，非必要時不需要）。

## 安全性說明

- 只監聽本機的 Tailscale IP（IPv4 / IPv6），不使用萬用位址；預設非特權埠 8443。
- 拒絕以 root 執行（`serve`、`passwd`）。
- 只接受同一 Tailscale 使用者的裝置（whois 的 user 必須等於本機的 user）；**有 tag 的節點一律拒絕**；查詢失敗即拒絕。
- 網頁密碼（argon2id）之外，所有 POST / DELETE / WebSocket 都檢查 `Origin`；cookie 為 `__Host-` 前綴、`Secure`、`HttpOnly`、`SameSite=Strict`；
  連續錯誤 5 次冷卻 15 分鐘；回應附 CSP 等安全標頭。
- 憑證與私鑰只放記憶體（每 24 小時向 tailscaled 重取），不寫入磁碟。
- 登出、改密碼或到期後，已連線的 WebSocket 約 10 秒內中斷。
