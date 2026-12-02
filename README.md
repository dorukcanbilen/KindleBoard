# KindleBoard

A browser proof of concept for creating cards and answering them on a separate Kindle-shaped screen. It supports a local file-backed server and free GitHub Pages hosting with GitHub API storage.

## Hosted app

- Authoring and answers: https://dorukcanbilen.github.io/KindleBoard/admin.html
- Client screen: https://dorukcanbilen.github.io/KindleBoard/client.html
- Repository: https://github.com/dorukcanbilen/KindleBoard

On each page, open **GitHub connection / token** and follow the link to create a fine-grained personal access token. Select **Only select repositories > KindleBoard**, set **Repository permissions > Contents > Read and write**, choose an expiry, and generate it. Paste it into the password field and select **Connect token** on both pages. Do not put the token in the repository or a URL.

Tokens are kept only in the current page's memory, not browser storage or deployed assets. Reloading/disconnecting forgets them. The token can modify repository contents, not just answers, so limit it to this repository and revoke it if exposed. Never use a token for someone else's repository/site.

Connected pages synchronize every **5 seconds**. Without a token, anyone can read a public snapshot; automatic reads are limited to every three minutes to avoid exhausting GitHub's unauthenticated API quota. Writes require a token. Queued client answers remain local until a token is connected.

Questions and response history are **public**, including old versions in Git history. Hosted data is stored in `data/state.json` on `main`, using SHA comparisons, conflict retries, and idempotent response IDs. This single-file POC stops writes before 850 KB; it is not an unlimited database. Hosted timestamps use client clocks; GitHub commits provide separate persistence evidence, not a trusted response-entry time.

GitHub Actions deploys the static `public/` app after source changes. Data-only commits do not redeploy the site. `npm run build` generates the repository-subpath-safe site in ignored `dist/`; it contains no tokens. The local Node server is not deployed or required by the hosted app.

## Run

Requires Node.js 20 or newer. The application has no runtime dependencies.

```sh
npm start
```

- Authoring and answers: http://127.0.0.1:4173/admin
- Client screen: http://127.0.0.1:4173/client

Open both pages side by side. Publish a card on the author board; it appears on the client at the next check. Submit an answer; it appears on the author board. On the client, use **Answered > Edit answer** to change it. Every submission/edit retains its own action timestamp and server receipt timestamp.

Supported cards: information, yes/no, single choice, and multiple choice. New cards appear first. Published edits create new revisions; old answers remain associated with the original question. Archive hides a card without deleting its history; Restore makes it available again.

The client saves drafts, cached questions, and pending answers in this browser. If the server stops, leave the already-loaded client open to answer offline. Start the server again to upload queued answers automatically. The application itself is not cached for a completely offline page navigation. Do not clear browser storage while answers are pending.

New content does not overwrite a partially selected answer. Use **New cards available** to reveal incoming content; the draft remains available, including when its question was revised or archived. Concurrent answer changes are rejected rather than overwritten, with an explicit review/retry action.

## Storage and limitations

- Server data persists across restarts in `data/local/state.json`, which is ignored by Git. Back up this file while the server is stopped. Run only one server process against a data file.
- Each browser profile/origin has a local device ID. Tabs in the same profile share it. Use a separate profile or private browser context to simulate another device.
- This is a **local-only demo**, bound to `127.0.0.1`. It has no login. Other local processes can access its data. Do not expose it through a public tunnel or change the listen address without adding authentication.
- Local mode needs no GitHub account or payment and uploads nothing. Hosted mode uses the public repository described above; local demo data is not automatically migrated there.
- The four UI design colors are black, white, and two grays. Font antialiasing may render intermediate shades.
- Five seconds is the polling interval, not a delivery guarantee. Browsers can throttle background tabs and stop scripts when a computer sleeps.
- Native Kindle integration and sleep-time waking remain pending until the hardware is available. The browser test is not evidence that Kindle wakeups work.

To use a different local port or data file:

```sh
PORT=4174 KINDLEBOARD_DATA_FILE=data/local/another-demo.json npm start
```

Changing the port creates a different browser origin, so it will have a separate device ID and drafts.

## Validation

```sh
npm install
npm run check
npm test
npm run build
npm run test:browser
```

Browser tests use installed Google Chrome through Playwright and start isolated local/static test servers with temporary data. Hosted-mode tests mock GitHub's API, test repository-subpath assets and links, and verify that tokens are not persisted or shared between tabs. No production/demo data is modified. If Chrome is unavailable, install it or adjust the browser channel in `playwright.config.js` to a locally available Playwright browser.
