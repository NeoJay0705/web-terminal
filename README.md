# web-terminal

單一使用者的小型服務：讓你在瀏覽器（電腦或手機）使用家裡機器上既有的 tmux session，
只能經由 Tailscale 連線，並強制後量子（post-quantum）保護。

- Go 單一執行檔（前端以 `go:embed` 打包），一般使用者身分執行，不需要 root。
- 每個瀏覽器分頁 = 一個 `tmux attach`；斷線後 session 仍保留，可從家裡的終端機同時使用同一個 session。
- 前端：xterm.js、輸入框（可打中文、送出前先複製原文與長文字分段）與手機按鍵列、語音輸入、看舊內容與歷史檢視（純文字，可選取複製）、剪貼簿複製、session 拖曳排序與改名、字級調整、自動重連、深色 / 淺色主題。
- 主題：標題列的 ☀ / ☾ 按鈕切換深色（預設）與淺色，整個畫面（含終端機底色與字色）一起換；各裝置的瀏覽器各自記住。終端機內程式自訂的顏色（例如 pi、vim 的配色）不受影響。

## 前置條件

1. 已安裝並登入 Tailscale（各裝置 ≥ 1.106），tailnet 已啟用 **MagicDNS** 與 **HTTPS 憑證**。
2. 讓一般使用者可向 tailscaled 取得憑證：在 `/etc/default/tailscaled` 加入

   ```
   TS_PERMIT_CERT_UID=<你的 uid>
   ```

   然後 `sudo systemctl restart tailscaled`。（`id -u` 可查 uid；這只開放取憑證，不給 operator 權限。）
3. `~/.tmux.conf` 加入 `set -g history-limit 10000`；tmux 已在執行時執行 `tmux source-file ~/.tmux.conf`
   （只對之後新建的 session 生效，agy、bash 的「歷史」最多 10000 行）。
   若要讓 Pi 的複製內容送到瀏覽器，另需設定 `set -s set-clipboard on`（見下方「複製與 tmux 設定」）。
4. 需要 Go（建置用）與 tmux（Pi 的完整歷史需要 tmux 3.2 以上；較舊版本會退回只顯示目前畫面）。

## 建置與使用

```sh
go build -o web-terminal ./cmd/web-terminal

./web-terminal passwd              # 設定 / 變更網頁密碼（至少 12 字元；變更後所有已登入裝置失效）
./web-terminal serve [--port 8443] # 前景執行；Ctrl+C 結束
```

瀏覽器開啟 `https://<machine>.<tailnet>.ts.net:8443`（`<machine>.<tailnet>.ts.net` 為本機的 MagicDNS 名稱），輸入密碼。
登入後該裝置記住 30 天。
網址加上 `?session=<名稱>` 可直接進入指定 tmux session（若尚未登入，會在登入後自動進入）。

其他旗標：`--tailscaled-socket <path>`（預設 `/run/tailscale/tailscaled.sock`）、`--tmux-socket <name>`
（預設使用 tmux 預設 socket，與家裡共用；測試時用來隔離）、`--agy <path>`（語音輸入用的 agy，見下）。
密碼、登入狀態與 session 排序存放於 `$XDG_CONFIG_HOME/web-terminal`（預設 `~/.config/web-terminal`，權限 0700 / 0600）。

## 標題列的後量子標記

| 標記 | 意義 |
|---|---|
| `PQ-TLS` | 這條 TLS 連線的金鑰交換是 ML-KEM 混合群組（瀏覽器與伺服器之間的後量子保護） |
| `PQ-TS` | 這條 TLS 使用一般金鑰交換，但 Tailscale 的 WireGuard 隧道目前是後量子混合（`Protocol=wg-v1-ts-pqh-v1`） |

伺服器在 TLS 握手階段判定：若對端目前的 WireGuard 隧道已是後量子 → 一般 TLS 1.3；
否則 TLS 1.3 只允許 ML-KEM 混合群組，不支援的客戶端握手失敗（前端會顯示「無法連線（網路中斷或安全檢查未通過）」並持續重試）。
無法確認時一律拒絕。

## 操作說明

### 游標與按鍵

- **Cmd+← / Cmd+→**：焦點在終端機時，游標移到行首 / 行尾（送出 Home / End），在 Pi、agy、bash 都有效，不會觸發瀏覽器上一頁 / 下一頁；焦點在網頁輸入框時維持系統原本行為。
- **Shift+Enter**：送出 Ctrl+J（`\n`）— 在 Pi 等程式內為換行，在 bash 與一般 Enter 相同，raw 模式程式會收到 Ctrl+J。
- **手機按鍵列**（只在觸控裝置顯示）：共 14 鍵：`Esc`、`Tab`、`↑`、`↓`、`←`、`→`、`⏎`、`^C`、`|`、`~`、`/`、`-`、`PgUp`、`PgDn`。

### 捲動與看舊內容

- **agy、bash 等一般程式**：在終端機上往上滾滾輪（電腦）或單指往下滑（手機），會打開純文字的舊內容檢視（與「歷史」同一個畫面）。每台裝置各自觀看，不影響其他裝置，也不會改變程式狀態。
  - 回到即時畫面：往上捲過後再捲回最底、點「回到最新」、按實體鍵盤的 `Esc`（不會送給程式），或直接打字（含輸入法、貼上、聽寫、手機按鍵列與輸入框「送出」）；打出的字會完整送給程式，不會漏字。
  - 在檢視中按方向鍵、PgUp / PgDn、Home / End、Cmd+← / → 會捲動檢視內容，不會送給程式。
- **Pi 等支援滑鼠的程式**：滾輪與手指滑動照舊直接交給程式自己捲動（所有連到同一 session 的裝置共享捲動位置）。tmux 捲動模式（copy-mode）與 less、vim 等其他全螢幕程式不受影響。

### 複製與 tmux 設定

- **自動複製**：
  - 在 **Pi** 裡拖曳選取、按 `Ctrl+X` 或執行 `/copy`，會自動複製到目前正在操作的裝置。
  - 在 **agy、bash 或「歷史」檢視**裡用滑鼠拖曳選取，放開後就會自動複製（手機在「歷史」裡可長按選取）。
  - 只有最近操作過、顯示中且有焦點的那台裝置會自動寫入剪貼簿；同一 session 上其他裝置不會被自動覆寫，最多顯示「點一下複製」。
- **複製提示**（浮在終端機右下角，不改變終端機行數）：
  - 成功：短暫顯示「已複製 N 字」（按「送出」時為「已複製並送出」）。
  - 瀏覽器不允許自動寫入或裝置未在操作中：顯示「尚未複製（N 字）」與「點一下複製」按鈕（保留到按下或按 ✕ 關閉）；點按鈕仍被拒絕時顯示「瀏覽器不允許複製（N 字）」。
- **安全**：網頁**只寫入、絕不讀取**裝置的剪貼簿；程式送來的讀取剪貼簿要求一律忽略、不回應。
- **Pi 複製所需的 tmux 設定**：
  - Pi 複製需要 tmux 開啟 `set -s set-clipboard on`。先用 `tmux show -s set-clipboard` 記下原本的值（通常是 `external`），再同時套用到執行中的 tmux 與設定檔：

    ```sh
    tmux set -s set-clipboard on
    # 並於 ~/.tmux.conf 加入一行（重啟 tmux 後仍有效）：
    # set -s set-clipboard on
    ```

  - **影響範圍**：對同一個 tmux 伺服器的**所有 session** 生效。任何 session 裡的程式都可以寫入 tmux 暫存區與已連接終端機（含家裡本機終端機）的剪貼簿，也可以讀取 **tmux 暫存區最新一筆內容**（包含透過 SSH 執行的遠端程式），但讀不到 Mac 或 iPhone 自己的剪貼簿。
  - **還原方式**：執行 `tmux set -s set-clipboard external`（或先前查到的原值），並從 `~/.tmux.conf` 移除 `set -s set-clipboard on`。
  - **Pi 條件與上限**：Pi 只在透過 SSH 執行、沒有桌面顯示，或啟動時設定 `PI_CLIPBOARD_OSC52=1` 時才會把複製內容送到終端機（在家裡桌面啟動的 Pi 請加上 `PI_CLIPBOARD_OSC52=1` 重開，或改用「歷史」複製）。單次複製上限約 **75 KB**，超過時 Pi 會報錯，請分段複製。

### 「歷史」

- **agy、bash 等一般程式**：顯示最多 10000 行純文字（依 tmux `history-limit`），可捲動與選取複製。
- **Pi**：顯示畫面上最後約 **2000 列**對話（會自動去掉捲軸線條與行尾空白）。做法是把該視窗暫時加高不到 1 秒再恢復原狀（若服務途中中斷，tmux 計時器會在 10 秒內自動還原）：
  - 這段短暫時間內，其他連到同一 session 的裝置畫面會閃一下。
  - 如果原本在 Pi 裡往上捲著，Pi 會回到最新位置；輸入到一半的草稿不受影響。
  - 若 Pi 正在持續輸出回覆（畫面在 2.5 秒內一直變動）、視窗有分割多個 pane，或前景程式名稱不是 `pi`，可能只顯示目前畫面；等輸出結束後再按一次即可。
  - 內容與 Pi 畫面上顯示的一樣（收合的工具輸出仍為收合，折行處為換行）。超過約 2000 列的更早內容，電腦可在 Pi 內捲動並拖曳複製；手機可捲動閱讀，或用 `/copy` 複製最新一則回覆。
- **less、vim 等其他全螢幕程式**：不會加高視窗，與先前相同只顯示目前畫面與進入程式前的捲回內容。

### Session 清單（☰）

- **拖曳排序**：按住每列左邊的「≡」上下拖曳（滑鼠與手指皆可；其他區域維持點選與捲動清單）。順序儲存在伺服器端，所有裝置看到的順序相同，重新整理或重啟 web-terminal 後都保留；新開的 session 排在最後。
  - 因為順序以 tmux 的內部編號記錄，**tmux 或電腦重新啟動後**所有 session 都是新的，排序會從頭開始。
- **改名**：點「改名」直接修改真正的 tmux session 名稱，不中斷程式、不改變排序，其他已連線裝置也會自動更新（在家裡直接用 tmux 改名時，約 10 秒內跟上）。名稱只能使用英數字、底線（`_`）與連字號（`-`），最長 32 字。
- **安全關閉**：關閉時會同時核對名稱與編號；若清單已過期（例如該名稱已換給別的 session），不會關閉任何 session，只會更新清單並提示再確認一次。

### 輸入框、「送出」與長文字

- 電腦與手機皆顯示輸入框：框內按 Enter 為換行，點「送出」才會送出（不含 Enter）；輸入框空白時點「送出」= 送出 Enter（不碰剪貼簿；未連線時提示「尚未連線」）。
- **送出前先複製**：有文字時點「送出」，會先將完整原文複製到這台裝置的剪貼簿並立刻送出。成功顯示「已複製並送出」；複製失敗仍會送出，並顯示「已送出，但沒有複製成功」與「點一下複製」。
- **未連線時**：顯示「尚未連線，文字已保留在輸入框」，文字不會清空、不會送出，也不動剪貼簿。
- **長文字分段**：經由「送出」或直接在終端機貼上的長文字，都會自動分段傳送（每段最多 32 KiB，不切斷中文字或控制碼），避免超過單筆訊息上限。
  - **限制**：若傳送途中真的斷線，或網路慢到每秒低於約 **1 KB**，可能只送到一部分（完整原文已在剪貼簿）。此時程式若停在等待貼上結束的狀態，在 Pi 裡可從輸入框再送出任意文字恢復（再刪掉殘留文字），在 bash 裡按 `Ctrl+C`。
- **為什麼含 `$1` 或 `$@` 的指令可能看起來被截斷**：web-terminal 會原封不動送出你輸入的文字。如果送出的指令在第一個空白後被截短，通常是接收程式自己的提示詞範本或 shell 展開參數造成的（例如範本寫了只取第一個詞的 `$1`，而不是取全部內容的 `$@`）；請幫參數加上引號，或調整該程式的範本設定。

### 矮視窗與字級

- **自動合併版面**：在電腦瀏覽器（滑鼠指標）上，當視窗高度 ≤ 640 px 時，標題列與輸入框會自動合併成底部同一列（`PQ-TLS` / `PQ-TS` 標記仍會顯示），終端機預設字級會由 13 降為 12，讓畫面多出幾行（例如 Pi 的 `/model` 選單）。較高的視窗與手機維持原本版面與預設字級 13。
- **字級調整**：打開 session 選單（☰），底部有「字級 A− / A＋」（範圍 9–20），調整後立即套用並由各裝置各自記住；手動調整過後，以你設定的字級為準。

## 語音輸入

在輸入框旁按 🎤 開始錄音、再按一次（■）停止；辨識結果會附加到輸入框最後，**不會自動執行**，要按「送出」才會送進終端機。
錄音沒有 2 分鐘限制：錄到約 60 秒後，會在說話停頓處把聲音切成一段在背景送去辨識（錄音不中斷；一直沒停頓時最晚約 110 秒在最安靜處切），
文字依錄音先後陸續加到輸入框；辨識中也可以立刻開始下一次錄音。連續 30 秒無聲會自動停止；安全上限 30 分鐘（28 分鐘起提示，到時若還在講話會等停頓再停，最多再延長 2 分鐘）。
某段辨識失敗時其他段照常加入，狀態列顯示失敗段數與「重試」（重試的文字加在輸入框最後）；沒有偵測到說話的段不會加入文字。

- 需要家裡那台機器已安裝並登入 `agy`。以 `--agy <path>` 指定 agy 執行檔（預設 `agy`，由 PATH 解析；空字串 `--agy ""` = 停用語音輸入；找不到 agy 時也會停用並記一行 log）。
  若 web-terminal 由 systemd 啟動，請確認服務的 `PATH` 含有 agy 所在目錄，或直接傳絕對路徑（例如 `--agy <absolute-path-to-agy>`）。
- 隱私：錄到的音檔會經 agy 送到 Google Gemini（模型 `gemini-4-hydrogen-low`）做辨識。送出前會在本機剪掉無聲段，整段沒有說話就不送。
- web-terminal 不儲存音檔（只在記憶體），log 不記音檔或轉寫內容；每次辨識結束後會用 `agy conversations clean --yes <id>` 刪除該筆 agy 對話紀錄。
  （web-terminal 若在辨識途中被強制終止，該筆紀錄可能殘留。）
- 瀏覽器需允許麥克風（HTTPS 網址即可）。電腦版也會顯示輸入框（按鍵列仍只在觸控裝置顯示）。
- 伺服器只在 `agy` 可用時啟用此功能；`GET /api/me` 的 `voice` 欄位為 `false` 時前端不顯示 🎤。

## iPhone「加入主畫面」

以 Chrome（或 Safari）開啟網址 → 分享 → 「加入主畫面」。之後從主畫面圖示開啟即為全螢幕（standalone）。

## 更新與換回舊版

使用 `scripts/replace.sh` 進行更新或換回，工具會沿用原程序的參數與環境變數、不操作任何 tmux 指令，並保留執行中的舊檔為 `web-terminal.prev`（換回時將換下的版本存為 `web-terminal.undone`）。所有目標參數皆為必填，沒有預設值；不加 `--go` 只做檢查、不會更動服務。

執行工具時**不要把輸出接到其他指令**（例如 `| head`），也**不要設定短於 90 秒的時間限制**（最壞情況停舊、起新與自動換回共需約 70 秒）。

```sh
# 1. 建置新版到另一個檔名（勿直接覆寫執行中的 web-terminal）
go build -o web-terminal.new ./cmd/web-terminal

# 2. 先檢查目標，確認無誤後再加上 --go 執行更新
scripts/replace.sh update --dir <目錄> --pid <行程編號> --port <埠> --log <記錄檔> --new <新執行檔>
scripts/replace.sh update --dir <目錄> --pid <行程編號> --port <埠> --log <記錄檔> --new <新執行檔> --go

# 換回舊版（不需要同一個 shell；會啟動 <目錄>/web-terminal.prev）
scripts/replace.sh rollback --dir <目錄> --pid <行程編號> --port <埠> --log <記錄檔> --go
```

結束碼意義：

| 結束碼 | 意義 |
|---|---|
| `0` | 成功完成更新或換回 |
| `1` | 前置檢查未通過，執行中的服務沒有被動到 |
| `2` | 參數用法錯誤 |
| `3` | 新版在 20 秒內未開始監聽，工具已自動換回先前的版本 |
| `4` | 啟動失敗且無法自動換回，服務目前已停止，需要人工處理 |

**遇到結束碼 `4`（服務已停止）時的處理**：請重新登入一個乾淨的 shell（避免殘留測試環境變數），切換到 `<目錄>`，將工具最後一行印出的備份檔（`web-terminal.prev` 或 `web-terminal.undone`）複製成 `web-terminal`，再手動啟動：

```sh
cp -f <備份檔> web-terminal                                   # 例如 web-terminal.prev 或 web-terminal.undone
setsid ./web-terminal serve </dev/null >><記錄檔> 2>&1 &      # 若原先有其他旗標（例如 --port <埠>）請一併加上
```

若決定換回舊版且不再需要 Pi 複製，可同時依上方「複製與 tmux 設定」的還原步驟改回 `set-clipboard`。

## 測試

```sh
go vet ./... && go test -race -count=1 ./...  # Go 靜態檢查與單元 / 整合測試（隔離 tmux socket 與假 tailscaled）
node --test web/test/                         # 前端單元測試

# 預設端對端測試（V9、deeplink、語音與長錄音分段、主題、TUI 複製 / 捲動 / 清單 / 版面；不含相容性測試除非設定 WT_E2E_OLD_BIN）
cd e2e && npm ci && npx playwright test

# 真實程式測試（針對真實 pi、agy、bash、less，以及有安裝時的 vim；全程隔離目錄與 tmux socket，不呼叫模型）
cd e2e && npx playwright test -c real.config.mjs

# 新舊版本相容性測試（需先以 git archive 或 git worktree 建出舊版執行檔，例如 commit 029daf0）
cd e2e && WT_E2E_OLD_BIN=<舊版執行檔路徑> npx playwright test compat.spec.mjs
```

- **預設 e2e 需要**：本機在 tailnet 上且 `tailscale` CLI 可用、已設定 `TS_PERMIT_CERT_UID`、有 `go` 與 `tmux`，以及 Playwright 對應的 Chromium（若找不到可執行 `npx playwright install chromium`）。會自行建置執行檔，以隨機 `--tmux-socket`、暫存 `TMUX_TMPDIR` / `XDG_CONFIG_HOME`、暫時密碼與假 agy（`e2e/fake-agy.mjs`）執行，結束後清除，不碰預設 tmux 與真實設定目錄。
- **真實程式測試額外需要**：`PATH` 上有 `pi`、`agy`（缺哪一個就跳過對應項目；R7 版面測試另需系統字型 `DejaVu Sans Mono`）。
- **相容性測試額外需要**：由 `WT_E2E_OLD_BIN` 指向事先建置好的舊版執行檔；未設定時會自動跳過並印出原因。

## 安全性說明

- 只監聽本機的 Tailscale IP（IPv4 / IPv6），不使用萬用位址；預設非特權埠 8443。
- 拒絕以 root 執行（`serve`、`passwd`）。
- 只接受同一 Tailscale 使用者的裝置（whois 的 user 必須等於本機的 user）；**有 tag 的節點一律拒絕**；查詢失敗即拒絕。
- 網頁密碼（argon2id）之外，所有非 GET API（POST / PUT / PATCH / DELETE）與 WebSocket 都檢查 `Origin`；cookie 為 `__Host-` 前綴、`Secure`、`HttpOnly`、`SameSite=Strict`；
  連續錯誤 5 次冷卻 15 分鐘；回應附 CSP 等安全標頭。
- 憑證與私鑰只放記憶體（每 24 小時向 tailscaled 重取），不寫入磁碟。
- 登出、改密碼或到期後，已連線的 WebSocket 約 10 秒內中斷。
