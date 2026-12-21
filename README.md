# TransComic 漫譯

TransComic 是獨立的漫畫閱讀及翻譯網站。你也可以從 Aulama Translate 的「翻譯漫畫」連結進入。搜尋 Comix 書目或貼上作品連結，即可查看章節、加入書庫及閱讀原文。

- **帳戶**　使用 Aulama ID 登入。點選頭像可查看方案及前往帳戶設定。登出後，同一瀏覽器中共用這次登入的 Aulama 服務也會登出。
- **閱讀**　支援長條、單頁、雙頁、左右翻頁、縮放和全螢幕。閱讀位置會保存在目前瀏覽器。
- **翻譯**　可選擇指定章節，或核對完整目錄後翻譯整套。標準翻譯使用支援圖片的免費 OpenRouter 模型，並以 OCR 檢查原文及繁體中文排字。未通過檢查的頁面會標示為需要重譯。
- **書庫**　各帳戶獨立儲存收藏及閱讀進度。選取多話後只會翻譯尚未完成的頁面，同一版本的譯圖由獲授權的讀者共用。可切換原文和譯文。來源離線時，仍可查看已儲存的書目及頁面。移出書庫會保留頁面及閱讀位置。
- **Premium 圖片翻譯**　最高管理員選好章節或全套後，揀「GPT 圖片翻譯」再按「開始翻譯」。伺服器會在背景處理繁體中文版，沿用已核對的譯頁。純色頁不調用模型。無法安全嵌字時，核對過的譯文會列在原圖下方。
- **手動合圖**　最高管理員可合併一至兩頁、匯入同尺寸譯圖，逐頁核對。

## 本機啟動

使用 Node.js 22.13 或以上、Chromium、Python 3.10 或以上，以及附英文語言資料的 Tesseract。中文排字需要繁體中文字型。

```bash
cp .env.example .env
npm ci
npx patchright install chromium
python3 -m venv .venv-ocr
.venv-ocr/bin/pip install -r requirements-ocr.txt
```

在 `.env` 設定 `OCR_PYTHON_PATH=.venv-ocr/bin/python`。使用標準翻譯時需提供 `OPENROUTER_API_KEY`。免費模型受供應商額度限制，無法確認零收費時會停止處理。閱讀原文毋須翻譯金鑰。

如已安裝 Ollama 及 `qwen3:8b`，可開啟 `TRANSCOMIC_LOCAL_DIALOGUE=1`，優先在本機處理辨識清晰的英文對白。Premium 自動翻譯預設關閉。啟用時須在伺服器設定 `TRANSCOMIC_IMAGE_API_KEY`、`TRANSCOMIC_IMAGE_UNTIL`（UTC 截止時間）和 `TRANSCOMIC_IMAGE_MAX_REQUESTS`（本期最多提交次數）。可用 `TRANSCOMIC_IMAGE_MAX_EDITS` 另外限制圖片請求次數。設定 `TRANSCOMIC_IMAGE_SECONDARY_KEY` 後，圖片請求會使用第二條金鑰，Luna 仍使用主金鑰。如由供應商管理每月金額上限，設定 `TRANSCOMIC_IMAGE_UNTIL=never`、`TRANSCOMIC_IMAGE_MAX_REQUESTS=provider` 並省略 `TRANSCOMIC_IMAGE_MAX_EDITS`。書目翻譯可獨立設定 `TRANSCOMIC_CATALOG_MAX_REQUESTS=provider`。所有請求仍會記錄用量。

執行 `npm run dev`，開啟 [本機 TransComic](http://127.0.0.1:5173/transcomic/)。使用 `npm run check` 檢查程式及測試。正式建置及啟動使用 `npm run build` 和 `npm start`。

## 部署與私隱

- 本機開發可使用 `AUTH_MODE=off`。正式環境使用 `AUTH_MODE=proxy`，只讓可信任的閘道連線至本機服務，並由閘道覆寫身份標頭。所有操作僅限最高管理員。閘道須從 Aulama ID 驗證結果覆寫 `X-Aulama-Subject` 及 `X-Aulama-Role`，並設定與伺服器匹配的私有驗證標頭。未驗證的帳戶不會建立個人資料庫。
- 只把金鑰放在伺服器。書目、原圖和譯圖存於非公開的 `DATA_DIR`。提交翻譯時，圖片和所需上下文會傳給已設定的模型服務。
- 可選用私人連接器。在來源端設定 `COMIX_LOCAL_SOCKET` 後執行 `node dist-server/connector.js`，在服務端設定連到該私人通道的 `COMIX_PRIVATE_SOCKET`。兩端均須使用受保護的 Unix socket。來源要求驗證或拒絕存取時會停止該請求。

## 使用與授權

只應處理你擁有、獲授權或法律容許處理的內容。請勿繞過存取控制、批量鏡像網站或重新分發未獲授權的作品。

本項目受 [manga-translator-ui](https://github.com/hgmzhn/manga-translator-ui) 啟發，獨立實作，並非 Comix 或 OpenAI 官方產品。原創程式碼採用 [MITNC-1.0](LICENSE) 授權。
