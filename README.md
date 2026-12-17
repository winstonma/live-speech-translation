# 語音即時翻譯聽寫

使用 Gemini Live API，將麥克風語音即時聽寫並翻譯成所選語言。來源語言可複選，也可自動偵測；語言選擇是辨識提示，並非嚴格限制。

## 本機執行

需要 Node.js 24 或更新版本及 pnpm 12.26.0。先安裝建置所需套件，再執行測試與建置：

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm dev
```

`pnpm check` 會使用 Biome 檢查格式與程式碼；可執行 `pnpm format` 自動格式化。

開啟 Vite 顯示的 localhost 網址。麥克風需要 HTTPS 或 localhost。正式建置及本機預覽：

```sh
pnpm build
pnpm preview
```

建置後的網站位於 `dist/`。在「Settings」輸入 Gemini API Key，然後選擇語言並開始聽寫。可在 [Google AI Studio](https://aistudio.google.com/apikey) 建立或查看 Key。儲存的 Key 會留在瀏覽器的 localStorage；請勿使用共用裝置或將 Key 提交到 Git。此純前端應用程式會直接使用 Key 連接 Gemini，並不會隱藏 Key。使用 Gemini API 可能產生費用。

## GitHub Pages

1. 建立 GitHub 儲存庫並推送此專案。
2. 在儲存庫的 **Settings → Pages → Build and deployment** 將來源設為 **GitHub Actions**。
3. 推送到預設分支，或在 **Actions → Test and deploy** 手動執行工作流程。

工作流程會在推送和 Pull Request 時檢查格式及程式碼、執行測試及建置，只有預設分支會部署。Dependabot 每週檢查 pnpm 套件與 GitHub Actions 更新。部署完成後可在 Pages 設定或工作流程的部署環境中查看網站網址。

## 授權

本專案程式碼採用 [MIT 授權](LICENSE)。

### 圖示授權

設定圖示使用 [Font Awesome Free](https://fontawesome.com/) by Fonticons, Inc.，採用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 授權。
