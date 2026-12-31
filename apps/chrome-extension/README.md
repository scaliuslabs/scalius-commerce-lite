# Scalius Chat (Chrome extension)

A side panel that lets staff chat with their store. It is an MCP client of the store's dashboard
MCP server (`/api/v1/mcp/dashboard`), signed in with the staff member's own OAuth grant. Every tool
call has the same permissions, dry runs and owner approvals as any other agent.

## How it fits together

- **Sign-in** (`src/lib/auth.ts`): OAuth 2.1 with PKCE against the store's API (dynamic client
  registration, the dashboard's consent page). It runs through `chrome.identity.launchWebAuthFlow`
  with the redirect `https://<extension-id>.chromiumapp.org/`. Only the background worker refreshes
  tokens, one refresh at a time: a rotated refresh token presented twice revokes the connection.
- **Model calls** (`src/lib/mcp.ts#callModel`): `POST /api/v1/mcp/dashboard/chat` with the same
  token. The API adds the OpenRouter key, a secret setting of the app that turned the chat on
  ([plugins/assistant](../../plugins/assistant/README.md)), so no key ever ships in the
  extension. `GET` on the same path lists the models on offer.
- **The loop** (`src/lib/agent.ts`): list the MCP tools, stream the model's reply, run the tools it
  asks for, repeat (at most 60 steps a turn). A long chat is cut to what the route accepts
  (`fitForModel`): older tool results first, then the oldest messages. The loop runs in the side
  panel, so closing it stops the turn; finished steps are saved.
- **Photos** (`src/lib/photos.ts`): the composer's photo button uploads to the store's Files when the
  message is sent. The store's upload tools start and finish it; the bytes go to
  `PUT /api/v1/mcp/dashboard/uploads/{id}/parts/{n}`, since a tool call carries none and the
  connection's token holds only under the MCP address. The model gets the media ids and file names,
  never the picture, and uses the ids as product media.
- **Shell and files** (`src/lib/workspace.ts`, `shell.ts`, `store-command.ts`, `src/workspace.worker.ts`):
  beside the store's tools the model gets `bash`, `write_file` and `edit_file`. The shell is
  [just-bash](https://github.com/vercel-labs/just-bash), a bash written in TypeScript over an
  in-memory file system: it never touches the staff member's disk and has no network. It runs in a
  worker that Stop ends and that holds no token.
  - `store read <operationId>` runs `scalius_read` through the panel and leaves the rows in a file, so
    the model reads only what it prints. With `--all` it follows every page; it fails rather than save
    part of a list. There is no `store write`: changes stay visible as `scalius_write` calls.
  - `csv2json` is ours, since just-bash's own CSV and YAML tools, Python, JavaScript and SQLite do not
    run in a browser. There is no gzip and no Excel.
  - Files under `/work` are saved in IndexedDB for as long as the chat is kept (50 MB at most). Staff attach CSV, JSON and text files, which land in `/work/in`; what
    the model puts in `/work/out` gets a download button above the composer.
  - just-bash is beta: its version is pinned exactly. On an update, run the tests and the `workspace`
    step of the end-to-end check, since Node hides what a browser lacks.
- **History** (`src/lib/history.ts`): New chat puts the open chat, with its files, into IndexedDB, where
  the History button finds it to read or go on with. Each store keeps its newest 30, for 90 days;
  Delete and Disconnect remove them at once. They never leave the computer and are not shared between
  browsers.
- **Files, browser steps and one-time secrets**: a tool's file becomes a download button, its browser
  step a link. A one-time secret (a new access key, a webhook secret) is shown to the staff member
  once and is neither sent to the model nor saved.
- **Where it shows** (`src/background.ts`): the panel belongs to a tab, and only tabs on a connected
  store's dashboard or storefront have one. Chrome hides it on every other tab and brings it back,
  still running, with the tab. Chrome opens a panel only from a click, so staff open it once per tab:
  the dashboard's chat button, or the toolbar icon (off on other tabs). Panels on the same store
  share one chat, and one of them answers at a time.
- **Dashboard button**: the top bar's chat button, there while the AI assistant app is on, messages the extension directly
  (`externally_connectable`), which opens the panel in that tab. A store not connected yet gets its
  API address filled in, and staff press Connect. Any website can send those two messages, so they
  read nothing and connect nothing. Without the extension, the button offers the download.
- **Permissions**: connecting asks once, for the store's API, dashboard and storefront hosts. The
  extension sees the address of no other tab.
- **Download**: every dashboard serves the packed extension at `/scalius-chat.zip`, signed in or
  not (`scripts/admin-chat-extension.mjs` packs it in the dashboard build). An unpacked extension
  does not update itself: staff download it again. One-click install and updates need a Chrome Web
  Store listing.

The extension ID is fixed by the public `key` in `public/manifest.json`. The API admits only that
origin (`@scalius/shared/chat-extension`). A Chrome Web Store listing gets its own key: change the
manifest key and `CHAT_EXTENSION_ID` together.

## Run it locally

1. Start the stack (`pnpm dev`), open Apps, AI assistant in the dashboard, save an OpenRouter key and
   turn the app on. Without it there is no button, and the chat route answers 503.
2. `pnpm --filter @scalius/chrome-extension build` (or `dev` to rebuild on change), or download
   `/scalius-chat.zip` from the dashboard and unzip it.
3. In Chrome, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and pick
   `apps/chrome-extension/dist` (or the unzipped folder).
4. Reload the dashboard and press its chat button, then Connect, sign in and approve. Approving a connection needs the store owner signed in with two-step
   verification done, as for any agent.

## End-to-end check

`scripts/e2e.mjs` loads `dist/` into Playwright's Chromium and drives a local stack: sign-in and
consent, read questions, the shell and its files, a dry run and a money write through the owner's approval, token refresh,
model switching, Stop, history after reopening, the dashboard button and Disconnect. It calls a real
model, so it costs tokens: first save an OpenRouter key in that stack's AI assistant app and turn it on. It turns on two-step verification for the local admin if it is off and
keeps the TOTP secret in the stack's `--state` folder, so use a throwaway stack:

```bash
pnpm dev:admin --api-port 9787 --admin-port 9173 --storefront-port 9321 --state .wrangler/chat-ext-test
node scripts/dev-admin.mjs create --state .wrangler/chat-ext-test
node apps/chrome-extension/scripts/e2e.mjs --api http://localhost:9787 --admin http://localhost:9173 --state .wrangler/chat-ext-test
```
