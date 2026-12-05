# Contributing to myrec

PRs and issues are welcome — small ones (typos, docs, a single bug fix) included.

## Where to start

- Issues labeled [`good first issue`](https://github.com/LLNOZA/my-rec/labels/good%20first%20issue) are small and point to the files involved.
- For larger changes (new features, data format changes), please open an issue first.

## Repository layout

| Path | What |
| --- | --- |
| `app/ui` | UI (React + Vite), shared by the Mac app and the web version |
| `app/core` | Rust core: capture, transcription, storage, sync |
| `app/src-tauri` | Mac app shell (Tauri) |
| `app/helper` | Swift helper for audio capture and calendars |
| `server` | Server (Cloudflare Worker, plus a Node runner for local development) |
| `ios` | iPhone app (SwiftUI) |
| `app/CONTRACTS.md` | Behavior spec — update it when behavior changes |

## Running locally

Requirements: Node.js 24.13 or later. For the Mac app: macOS 14.2 or later, Rust and Xcode.

### UI only (easiest)

Runs the UI against mock data — no server or Mac app needed.

```bash
cd app/ui && npm install && npm run dev
```

Open http://localhost:5173.

### Server and web version

```bash
cd server && npm install
mkdir -p /tmp/myrec-local
DATABASE_PATH=/tmp/myrec-local/s.sqlite FILES_DIR=/tmp/myrec-local/files RECALL_MODE=mock LOGIN_PASSWORD=local-dev-pass PORT=8787 npm start
```

In another terminal:

```bash
cd app/ui && npm run dev -- --mode web --port 5174
```

Open http://localhost:5174 and sign in as `admin` with password `local-dev-pass` (server URL `http://localhost:8787`).

### Mac app

Copy `.env.example` at the repository root to `.env.local` and set your server URL. It can be left empty; you then enter the URL on the sign-in screen.

```bash
cd app && npm install && npx tauri dev
```

### iPhone app

See [ios/README.md](./ios/README.md).

## Tests

Please run the checks for the parts you changed. CI runs the server and UI checks on every PR.

```bash
cd server && npm test && npm run typecheck
```

```bash
cd app/ui && npm run build
```

```bash
cd app && cargo test -p myrec-core
```

## Pull requests

- One change per PR. Small PRs get reviewed faster.
- Describe what changed, why, and how you tested it (the PR template has sections for this).
- Screenshots help for UI changes.
- If you change behavior, update `app/CONTRACTS.md` too.
- Don't commit personal names, email addresses, server URLs or API keys. Server URLs belong in `.env.local`.
- Code comments and `app/CONTRACTS.md` are mostly in Japanese. English is fine for new comments.

## AI-assisted PRs

PRs written with AI tools (Claude, Copilot, Codex, …) are welcome. Please:

- Say in the PR that AI was used.
- List what you actually ran and checked, and what you didn't.
- Make sure you can explain the change yourself.

## License

Contributions are licensed under [AGPL-3.0-only](./LICENSE), the same as this repository.
