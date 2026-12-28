# Auto-load asbplayer Subtitles

Auto-load asbplayer Subtitles automatically finds Japanese subtitle files from [Jimaku](https://jimaku.cc) for the anime episode you are watching. It downloads the selected subtitle file and loads supported subtitle formats directly into [asbplayer](https://github.com/killergerbah/asbplayer).

## Features

- Detects the current anime series and episode on Crunchyroll.
- Handles Crunchyroll episode changes without requiring a full page reload.
- Resolves Crunchyroll seasons separately so later seasons use the correct Jimaku entry.
- Downloads matching subtitle files from Jimaku automatically.
- Loads supported subtitle files directly into asbplayer when available.
- Supports saved per-series filename filters for choosing a preferred subtitle release.
- Supports disabling downloads for a specific series.
- Supports temporarily disabling the extension globally.
- Deletes the previously downloaded subtitle file automatically by default.

## Setup

1. Install [asbplayer](https://github.com/killergerbah/asbplayer).
2. Download and unzip this extension, or build it locally.
3. Open `chrome://extensions/` in Chrome.
4. Enable Developer mode.
5. Click Load unpacked and select this project folder.
6. Create a [Jimaku account](https://jimaku.cc/login) and generate an [API key](https://jimaku.cc/account).
7. Open the pinned extension popup, enter the API key, and click Set.
8. Open an anime episode on Crunchyroll.
9. On asbplayer v1.23 or later, click the asbplayer icon in your browser toolbar or Extensions menu. Choose **External extensions**, find this extension's ID (shown on `chrome://extensions/`), click **Approve**, then **Confirm**. Keep the episode tab selected while subtitles load. On Chrome, the notification's **Open asbplayer** button is an optional shortcut that opens the approval screen in a new tab and returns you to the episode after approval. Approval is required once per extension installation.

The extension popup shows the currently detected series and episode. Use Saved filters to select a preferred subtitle filename pattern for a series.

asbplayer v1.25 and later reject simulated file drops. This extension uses asbplayer's approved extension API for automatic loading, with drag-and-drop support retained for older versions. If a subtitle was downloaded before approval, applying the saved filter again retries loading without downloading a duplicate file.

If you remove this extension from asbplayer's **External extensions** list, refresh the episode to request approval again. The existing subtitle download is reused.

## Build Locally

Prerequisite: Node 20 LTS.

```powershell
npm install
npm run build
Copy-Item .\chrome-manifest.json .\manifest.json -Force
```

After rebuilding, reload the unpacked extension from `chrome://extensions/`.
