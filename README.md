# Live Speech Translation

Transcribe and translate microphone audio in real time using the Gemini Live API. Select multiple source languages or use automatic detection; language selections are recognition hints, not strict limits.

## Run locally

Requires Node.js 24 or later and pnpm 12.26.0. Install dependencies, run the checks and tests, and start the development server:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm dev
```

`pnpm check` uses Biome to check formatting and code; run `pnpm format` to format automatically.

Open the localhost URL shown by Vite. Microphone access requires HTTPS or localhost. To build for production and preview locally:

```sh
pnpm build
pnpm preview
```

The built site is in `dist/`. Enter a Gemini API key in Settings, then select languages and start transcription. Create or view a key in [Google AI Studio](https://aistudio.google.com/apikey). Saved keys remain in the browser's localStorage; do not use a shared device or commit your key to Git. This client-side app connects directly to Gemini using the key and does not hide it. Gemini API usage may incur charges.

To route the Gemini Live WebSocket connection through a proxy, enter a `ws://` or `wss://` URL in Settings under **Proxy (optional)** and select **Save proxy**. Hostnames without a scheme default to `wss://`, and `http://` or `https://` URLs are converted to WebSocket URLs automatically. Changes take effect after selecting **Save proxy**. The proxy setting is saved in localStorage and can be cleared to connect directly again. The proxy can see your API key, audio and transcripts. Only use a proxy you trust. Unencrypted `ws://` and `http://` proxies send this data without transport encryption; use them only on trusted local networks.

When Gemini signals that an active connection is ending, the app reconnects automatically and continues the same transcript. Audio during the interruption is lost; select Stop to cancel reconnection.

## GitHub Pages

1. Create a GitHub repository and push this project.
2. Under **Settings → Pages → Build and deployment**, set the source to **GitHub Actions**.
3. Push to the default branch, or manually run the **Actions → Test and deploy** workflow.

The workflow checks formatting and code, runs tests, and builds on pushes and pull requests; only the default branch is deployed. Dependabot checks for pnpm package and GitHub Actions updates weekly. After deployment, find the site URL in the Pages settings or the workflow's deployment environment.

## License

This project's code is licensed under the [MIT License](LICENSE).

### Icon license

The settings icon uses [Font Awesome Free](https://fontawesome.com/) by Fonticons, Inc., licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
