# AI assistant

Turns on the store's chat. The app adds two things and runs no code of its own:

- a button beside the dashboard's search, which opens the Scalius Chat extension for Chrome
  ([apps/chrome-extension](../../apps/chrome-extension/README.md)), or offers its download;
- a form for the OpenRouter API key the chats use.

## Set it up

1. Make a key at [openrouter.ai](https://openrouter.ai), under Keys. Give it a spending limit there: every answer is
   charged to that account.
2. Open the app in the dashboard's Apps, paste the key, and turn the app on.
3. Press the new button beside search. The first time it offers the extension and says how to install it. Then press
   Connect in the extension's panel and approve, signed in as the store owner with two-step verification.

The key is stored encrypted and never reaches the browser: the store's API adds it to each model call. With the app
off, or without a key, the button is gone and the chat answers nothing.

What the chat may do is up to the connection, not to this app: it has the permissions the store owner gave it, and
what spends money or deletes something waits for the owner's approval.
