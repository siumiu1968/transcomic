# TransComic 漫譯

TransComic 是獨立的漫畫閱讀及翻譯網站。你也可以從 Aulama Translate 的「翻譯漫畫」連結進入。在探索頁選擇 Comix、MangaDex、Atsumaru 或 MangaDot，搜尋書名或貼上該來源的作品連結，即可查看章節、加入書庫及閱讀原文。MangaDot 由伺服器直接讀取，不需要 Mac 轉接。

- **帳戶**　使用 Aulama ID 登入。點選頭像可查看方案及前往帳戶設定。登出後，同一瀏覽器中共用這次登入的 Aulama 服務也會登出。
- **篩選**　在探索或搜尋頁選擇「篩選」，可按來源支援的條件篩選作品。最高管理員預設顯示全部分級（含 18+）。只想看一般作品，可在「內容分級」保留「安全」和「暗示性」再套用。切換來源時會沿用已套用的分級。
- **搜尋**　啟用書目翻譯後，輸入關鍵字搜尋會優先處理眼前的作品，並在背景翻譯其餘分頁的書名及已有簡介。只按分類瀏覽時會翻譯當頁作品。相同作品共用譯文，換關鍵字或篩選條件也不用重譯。搜尋不會啟動漫畫內頁翻譯。
- **章節來源**　「全部來源」列出同一話的各組版本。指定發佈組後，可按該組別搜尋、閱讀或選話翻譯。翻譯時亦可另選來源。若同一話在其他來源已有完整譯本，按「直接閱讀」即可開啟，不會提交翻譯。批量翻譯可略過已有譯本的話數，翻譯全套時每話只會處理一個版本。
- **閱讀**　支援長條、單頁、雙頁、左右翻頁、縮放和全螢幕。閱讀位置隨帳戶同步。Android 版還會在裝置上按帳戶及作品記住閱讀模式與翻頁方向。
- **[Android 下載中心](https://aulama.org/transcomic-downloads/)**　支援 Android 8.0 或以上的直向手機及平板。點按畫面中央可顯示或隱藏工具列，分頁模式下點按兩側可翻頁。閱讀設定可開啟音量鍵翻頁及保持螢幕亮起。程式會自動檢查更新，安裝前須由你確認。
- **翻譯**　最高管理員可選話、翻譯全套，或在閱讀器翻譯當前章節。按「開始翻譯」後，GPT 會在背景製作繁體中文譯圖。「翻譯進度」顯示所選章節的整體進度與各話百分比。
- **書庫**　各帳戶獨立儲存收藏及閱讀進度。選取多話後只會翻譯尚未完成的頁面，同一版本的譯圖由獲授權的讀者共用。可切換原文和譯文。來源離線時，仍可查看已儲存的書目及頁面。移出書庫會保留頁面及閱讀位置。
- **重譯**　預設沿用已核對的譯頁。勾選「再次翻譯已經翻譯的內容」才會使用額度重譯，通過整話校對後才取代原有譯文。
- **手動合圖**　最高管理員可合併一至兩頁、匯入同尺寸譯圖，逐頁核對。

## Mac 轉接

在 Mac 的專案目錄執行 `node mac/package.mjs`，然後在 Chrome 的 `chrome://extensions` 開啟「開發人員模式」，按「載入未封裝項目」，選擇產生的 `TransComic-Mac` 資料夾。請保留這個資料夾。

Chrome 啟動時會開啟轉接分頁。首次連線會綁定已登入的最高管理員帳戶。看到「已連線」後，網頁和 Android 同一帳戶的 Comix 搜尋、目錄及閱讀請求會使用這部 Mac。1.0.5 起亦支援尚未快取的 Comix 封面。更新後請在 Chrome 擴充功能管理頁重新載入「TransComic · Mac 轉接」。

請只讀取有權使用的內容。若原站要求人機驗證，Chrome 會顯示該分頁，請親自完成驗證。若原站直接拒絕提供封面，轉接會暫停讀取封面，仍可開啟目錄及閱讀。遇到請求限流時會暫停整個來源。

擴充功能只在專用分頁讀取指定內容，不會上傳 Cookie、整頁封存或瀏覽紀錄。按擴充功能圖示可開啟控制頁。關閉控制頁會停止這次轉接，「暫停轉接」會保留到下次手動繼續。

## Chrome import

在 Chrome 的擴充功能管理頁開啟「開發人員模式」，選擇「載入未封裝項目」，指定 [server/chrome](server/chrome) 資料夾，然後重新載入 TransComic。請保留此資料夾。

最高管理員可按「匯入目錄」，或在閱讀設定選擇「從 Chrome 匯入這一話」。如原站要求驗證，請在新開的 Comix 分頁完成。匯入完成後會返回 TransComic。中途關閉分頁可停止匯入。只匯入有權使用的作品。

擴充功能使用 Chrome 的網頁儲存權限，在本機從所選章節擷取已顯示的漫畫圖片。只傳送目錄資料或該話圖片，沒有 Cookie 權限，不上傳網頁封存或登入資料。

## 本機啟動

使用 Node.js 22.13 或以上、Chromium、Python 3.10 或以上，以及附英文語言資料的 Tesseract。中文排字需要繁體中文字型。

```bash
cp .env.example .env
npm ci
npx playwright-core install chromium
python3 -m venv .venv-ocr
.venv-ocr/bin/pip install -r requirements-ocr.txt
```

閱讀原文毋須翻譯金鑰。選頁校訂可在 `.env` 設定 `OCR_PYTHON_PATH=.venv-ocr/bin/python`。GPT 自動翻譯預設關閉。啟用時須在伺服器設定 `TRANSCOMIC_IMAGE_API_KEY`、`TRANSCOMIC_IMAGE_UNTIL`（UTC 截止時間）和 `TRANSCOMIC_IMAGE_MAX_REQUESTS`（本期最多提交次數）。可用 `TRANSCOMIC_IMAGE_MAX_EDITS` 另外限制圖片請求次數。設定 `TRANSCOMIC_IMAGE_SECONDARY_KEY` 後，圖片請求會使用第二條金鑰，Luna 仍使用主金鑰。如由供應商管理每月金額上限，設定 `TRANSCOMIC_IMAGE_UNTIL=never`、`TRANSCOMIC_IMAGE_MAX_REQUESTS=provider` 並省略 `TRANSCOMIC_IMAGE_MAX_EDITS`。書目翻譯可獨立設定 `TRANSCOMIC_CATALOG_MAX_REQUESTS=provider`。所有請求仍會記錄用量。

執行 `npm run dev`，開啟 [本機 TransComic](http://127.0.0.1:5173/transcomic/)。使用 `npm run check` 檢查程式及測試。正式建置及啟動使用 `npm run build` 和 `npm start`。

## 部署與私隱

- 本機開發可使用 `AUTH_MODE=off`。正式環境使用 `AUTH_MODE=proxy`，只讓可信任的閘道連線至本機服務，並由閘道覆寫身份標頭。所有操作僅限最高管理員。閘道須從 Aulama ID 驗證結果覆寫 `X-Aulama-Subject` 及 `X-Aulama-Role`，並設定與伺服器匹配的私有驗證標頭。未驗證的帳戶不會建立個人資料庫。
- 只把金鑰放在伺服器。書目、原圖和譯圖存於非公開的 `DATA_DIR`。提交翻譯時，圖片和所需上下文會傳給已設定的模型服務。
- 可選用私人連接器。在來源端設定 `COMIX_LOCAL_SOCKET` 後執行 `node dist-server/connector.js`，在服務端設定連到該私人通道的 `COMIX_PRIVATE_SOCKET`。兩端均須使用受保護的 Unix socket。如只想用連接器讀取章節和內頁，可改設 `COMIX_INTERACTIVE_SOCKET`。
- 如有受保護的私人桌面，可在連接器設定 `BROWSER_HEADLESS=0`。遇到人機驗證時，最高管理員可按「顯示驗證視窗」，在原站分頁完成驗證。連接器會等候最多 15 分鐘。原站明確拒絕或限流時，請遵守其重試時間。

## 使用與授權

只應處理你擁有、獲授權或法律容許處理的內容。請勿繞過存取控制、批量鏡像網站或重新分發未獲授權的作品。

本項目受 [manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui) 啟發，獨立實作，並非 Comix 或 OpenAI 官方產品。原創程式碼採用 [MITNC-1.0](LICENSE) 授權。
