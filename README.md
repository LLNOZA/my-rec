# myrec

English | [日本語](./README.ja.md)

myrec is a self-hostable meeting transcription app. It records and transcribes your meetings, can send a recording bot to calls, and writes summaries — all synced through a server you run on your own Cloudflare account.

- **Mac app** — transcribes your microphone and your browser's meeting audio (Meet, Zoom, …) as separate tracks. Use Apple's on-device speech recognition (free, audio is transcribed locally) or OpenAI `gpt-transcribe`, per meeting.
  - Save your personal Speechmatics API key under **Settings → Speechmatics** on the web or Mac. Changes and removal apply to the same signed-in account on both. Other members cannot use your key. The Mac receives a short-lived credential when you switch.
  - During a meeting, click the engine name to switch to Speechmatics Enhanced for live Japanese captions. The app streams microphone and meeting audio separately from that point on. Both streams count toward usage on your own Speechmatics account. Confirmed lines stay in the same meeting. Switch back at any time. Your default engine stays unchanged.
  - For Japanese ↔ English captions, open **同時翻訳** during standard transcription. Notify participants, share only the **myrec 字幕** window, then select **字幕を表示**. The server sends caption text and up to two preceding lines to Claude using your existing API key. API charges apply. Translations are temporary. Other tabs in the selected browser can be audible. Muting in the meeting app does not mute myrec.
- **Recording bot** — give it a meeting URL and a bot joins and records the call (via [Recall.ai](https://www.recall.ai/)).
- **Summaries and "Ask AI"** — decisions, open issues and next steps from each meeting, plus questions across all your meetings (Claude).
- **Web version and iPhone app** — browse, search and edit meetings, run live transcription, and call the bot from any device.
- **Server** — a single Cloudflare Worker with a Durable Object (SQLite). Optional R2 for audio.

**Contributing:** PRs and issues are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) to run it locally, and start with a [`good first issue`](https://github.com/LLNOZA/my-rec/labels/good%20first%20issue).

## How it works

- Start and stop transcription and the recording bot independently for each meeting. Use either or both; add one mid-meeting or stop one on its own.
- Browser audio is captured per process with a Core Audio process tap, so only the chosen browser is recorded — not other apps. Other tabs in the same browser are included.
- Captions appear once a phrase is finished and are saved with their timestamps. History shows "me" and "browser" lines in the order they were spoken.
- When both transcription and the bot are used, text and recording are merged into one meeting without transcribing twice.
- The Mac app keeps the source of truth in a local SQLite database. When sync is turned on, a copy goes to your server so your other devices can see it.
- Supported OS: **macOS 14.2 or later** for the Mac app.

## Repository layout

| Path | What |
| --- | --- |
| `app/ui` | UI (React + Vite), shared by the Mac app and the web version |
| `app/core` | Rust core: capture, transcription, storage, sync |
| `app/src-tauri` | Mac app shell (Tauri) |
| `app/helper` | Swift helper for audio capture and calendars |
| `server` | Server (Cloudflare Worker, plus a Node runner for local development) |
| `ios` | iPhone app (SwiftUI) |
| `app/CONTRACTS.md` | Behavior spec (Japanese) |

## Local configuration (`.env.local`)

The server URL is not stored in the repository. Copy `.env.example` at the repository root to `.env.local` (git-ignored) and set your Worker's URL:

```
MYREC_SERVER_URL=https://myrec.<your-subdomain>.workers.dev
```

It is read at build time and becomes the default server for the Mac app, the UI (`app/ui`) and the iPhone app, and the Mac app's update feed (`<URL>/updates/latest.json`). If it is empty, users enter the server URL on the sign-in screen.

## Deploying the server

The server runs as a Cloudflare Worker. Setup and deployment are described in [server/README.md](./server/README.md); on a Mac, run `cd server && bash scripts/cf-setup.sh` to configure secrets and issue tokens.

- The web version is served from the same Worker URL.
- API keys for OpenAI, Recall and Claude are set from the web version's settings.
- Audio sync needs an R2 bucket.

## iPhone app

[ios/](./ios/) contains a SwiftUI app: record and transcribe in-person meetings, call the recording bot, and browse, search and edit meetings, synced with the Mac app and the web version through the same server. See [ios/README.md](./ios/README.md).

## Approximate API cost for a 60-minute meeting

| Setup | Cost |
| --- | ---: |
| Transcription only (on-device) | $0 |
| Transcription only (OpenAI) | $0.54 |
| Recording bot only | $0.50 |
| On-device + bot | $0.50 |
| OpenAI + bot | $1.04 |

OpenAI: two tracks (mic and browser) of 60 minutes each, 120 minutes × $0.0045/min. Bot: a standard Recall bot for 60 minutes. Prices as of November 2026 — see [OpenAI](https://developers.openai.com/api/docs/models/gpt-transcribe) and [Recall.ai](https://www.recall.ai/pricing).

## License

[GNU Affero General Public License v3.0](./LICENSE) (AGPL-3.0-only). If you distribute a modified version, or run it as a service for others, you must publish its source under the same license.
