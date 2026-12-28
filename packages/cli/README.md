# Scalius CLI

Run a Scalius Commerce store from the terminal or from any agent (Claude Code, Codex, Cursor, OpenCode, Pi). One command connects everything:

```sh
npx scalius@latest init --server https://api.yourstore.com
```

Then restart the agent and ask it: "How did my store do today?"

Requires Node.js 22.12 or newer. The CLI runs only the reviewed operations the store publishes, never a route, method, header or database command you type.

## What init does

1. **Pairs once.** It opens `/connect` on the store, the merchant approves the shown code, and the credential is saved in the Scalius config directory (`SCALIUS_CONFIG_HOME` overrides the location), readable by you alone. With `--storefront` the same approval also gives a separate buyer connection, saved as its own `-storefront` profile. Only a store owner (Super Admin) who signed in with two-step verification can approve; otherwise the dashboard says what is missing.
2. **Connects each agent** (`--harness auto` by default):

   | Agent | Installed as |
   |---|---|
   | Claude Code | the `scalius` plugin in `~/.claude/skills/scalius` (skills and MCP server, `scalius@skills-dir`); older versions get the skills plus `claude mcp add --scope user` |
   | Codex | the `scalius@scalius-local` plugin from a local marketplace (`codex plugin add`); older versions get the skills plus `codex mcp add` |
   | Cursor | skills in `~/.cursor/skills`, server in `~/.cursor/mcp.json` |
   | OpenCode | skills in `~/.config/opencode/skills`, server in `opencode.json` |
   | Pi, other Agent Skills clients | skills; init prints the MCP entry to add |

   The MCP server is local: the agent starts `scalius mcp`, which forwards each MCP message to `https://<store>/api/v1/mcp/dashboard` with the paired credential. The credential never enters the agent's configuration.

   The entry starts an installed CLI of this version by its absolute path, never a project's `node_modules/scalius`: every project reads these user-level configs, so a repository must not pick the command. Without a global install it registers `npx -y scalius@<version> mcp`, which is slower at every agent start. To fix that, run `npm install -g scalius@<version>`, then `scalius init`.
3. **Verifies** with `scalius doctor`.

Running `init` again updates skills and registrations in place. `--no-open` prints the link instead of opening a browser, `--no-auth` skips the pairing and `--profile-name <name>` names the profile.

## Commands

```text
scalius init [--server <origin>] [--harness auto|claude,codex,cursor,opencode,pi,agents] [--storefront] [--no-auth] [--no-open]
scalius doctor [--harness ...] [--surface dashboard|storefront] [--latency]
scalius mcp [--surface dashboard|storefront]            stdio MCP server (agents launch this)

scalius ask "<question>"                                 = scalius_answer
scalius search "<goal>" [--limit 1-10]                   = scalius_search
scalius describe <operationId...> [--full|--examples]    = scalius_describe
scalius read <operationId> [--input j|@f|-] [--limit n] [--cursor c] [--all] [--ndjson] [--max-bytes n]
scalius write <operationId> [--input ...] [--dry-run] [--yes] [--approval <id>] [--wait-approval[=<seconds>]] [--open] [--idempotency-key auto|<key>]
scalius batch --input '{"steps":[...]}' [--dry-run] [--yes] [--approval <id>] [--wait-approval[=<seconds>]] [--open]
scalius bulk prices  (--ids sku,.. | --filter 'category=<id>') (--set <amount> | --percent <n> | --amount <amount>) [--minor] [--dry-run] [--yes] [--wait] [--wait-approval[=<seconds>]] [--open]
scalius bulk stock   (--items sku=qty,.. | --ids sku,.. --quantity <n>) [--location <id>] [--reason <text>]
scalius bulk tags    (--ids cus,.. | --filter 'tag=VIP,minOrders=4') [--add a,b] [--remove c]
scalius bulk status  (--ids prod,.. | --filter ...) --status active|draft
scalius bulk publish (--ids prod,.. | --filter ...) --channels ch,.. --action publish|unpublish
                     prices: amounts are in the store currency (--set 1500 is 1,500.00 BDT; --amount -100 takes 100 off);
                     the CLI reads the currency and its decimals from the store; --minor passes minor units (--set 150000 --minor)
                     prices, stock: a SKU is its code (TS-RED-M, any case) or its id (var_...); the CLI finds codes with
                     scalius read dashboard.resources.variants.lookup --input '{"body":{"skus":["TS-RED-M"]}}' (up to 90 codes)
                     a run in which every item is refused (an unknown SKU is not_found) exits 5 with the reasons, never ok:true
                     any kind: [--input '{"body":{...}}'] sends the raw body instead of the flags;
                     [--continue-run <id>] finishes a failed run where it stopped, with the other flags as they were
scalius export <orders|customers|products|inventory|report> --out <file> [--since YYYY-MM-DD] [--until YYYY-MM-DD]
                     report: --report <id> [--format csv|html]; html is a printable A4 page
scalius media upload <files...> --yes

scalius auth login|status|logout|revoke|token import
scalius profile list|use|show
scalius skill install [--harness <name>] [--force]

Global: --profile <name>  --output human|json  --select <pointers>  --jq <expression>
```

`ask`, `search`, `describe`, `read`, `write` and `batch` call the store's MCP tools, so the CLI and an agent get the same dry runs, approvals, response budgets and error hints. `operations search|describe|run|batch|refresh` is the REST lane, for raw file uploads, artifacts and browser continuations.

## Output

- JSON when stdout is not a terminal, text on a terminal; `--output` forces either.
- One envelope on stdout: `{ok, data, meta:{operationId, requestId, nextCursor, hasMore, total, truncated, replayed, idempotencyKey}}`.
- Errors on stderr: `{ok:false, error:{code, message, status, retry, retryable, hint, current, field, requestId}}`. `retry` says when to send it again: `same` (as it is), `after_read` (reread, reapply), `after_approval` (once the merchant approves) or `no`.
- `--select /items/*/id,/total` keeps only those JSON pointers (sent to the server for reads).
- `--jq '<expr>'` filters `data` with a built-in jq subset (paths, `[]`, pipes, `select`, `map`, `length`, `keys`, `sort_by`, `group_by`, object and array construction, `@csv`, `@tsv` and more); strings print raw.
- `read --all` follows `nextCursor`, or the list's own page, cursor or offset parameter, to the end and prints one record per line (NDJSON). If the store says more rows follow and the operation has no way to ask for them, it prints what it read and exits 8 (`more_pages_unread`). A page cut to the byte budget is fetched again with fewer rows, so no row is skipped; `429` waits for `retryAfterMs`.
- `--help --json` prints the command tree, flags and exit codes.

## Changes and approval

- `--dry-run` validates and previews a change and writes nothing (exit 11). With the global `--dry-run-exit-zero` or `SCALIUS_DRY_RUN_EXIT_ZERO=1` it exits 0, for scripts that stop on any nonzero exit. A prices dry run shows the change in the store currency; the server's before and after rows stay in minor units.
- A destructive, financial or security change, and any operation the registry marks `confirmation: required`, needs a person's approval while the grant's approval policy is on. The store answers 428 `confirmation_required` with a summary and a link for the grant's owner. `--yes` never approves such a change: any local process can read a CLI credential, so the store never takes the CLI's own answer as a person's approval.
- `--wait-approval[=<seconds>]` (default 600) waits for it in one command, on a terminal or off. It prints the summary and the link to stderr, then repeats the identical call until it runs (exit 0), the owner declines it (exit 10, stop) or the wait ends (exit 10 with the link). An approval that expires unanswered is asked for again. With JSON output each state change is one stderr line: `{"event":"approval","state":"pending"|"renewed"|"approved"|"declined"|"timeout"|"failed"|"interrupted",...}`. `--open` opens the link in the browser.
- Without it, a terminal waits for Enter and repeats the call; elsewhere the command exits 10. Once the owner approved, run the same command again within 5 minutes with `--approval <id>`: it runs once, for exactly that input.
- Every write that takes an idempotency key gets one automatically, reused for every retry within the run and printed in `meta.idempotencyKey`. Pass `--idempotency-key <key>` to replay an earlier attempt.

## Latency

`scalius doctor --latency` times what an agent session waits for. It starts the MCP server three times with the command a harness registered (else the one `init` would register) and prints the min and median of the start, the handshake, `tools/list` and one bounded read. It notes a launch through npx. A local stack also returns the server's own time for the read.

## Exit codes

`0` ok, `2` usage, `3` authentication, `4` authorization, `5` validation, `6` conflict, `7` temporary (retry), `8` server or contract, `10` needs the merchant's approval, was declined, or `--wait-approval` ended (nothing written), `11` dry run only (nothing written; `0` with `--dry-run-exit-zero` or `SCALIUS_DRY_RUN_EXIT_ZERO=1`), `130` interrupted.

## Skills and plugins

The package is itself a Claude Code plugin and a Codex plugin. Its `.mcp.json` runs `npx scalius@<version> mcp`; `init` writes a per-user copy that starts the installed CLI directly.

The eight skills are a `scalius` router plus `scalius-insights`, `scalius-catalog`, `scalius-sales`, `scalius-content`, `scalius-settings`, `scalius-marketing` and `scalius-storefront`. Each focused skill carries `references/recipes.md` (common merchant tasks, step by step) and `references/workflows.md` (the reviewed workflows). `pnpm --filter scalius generate:recipes` writes both from `scripts/recipes.source.json` and the operation manifest: never edit them by hand.

## Files, artifacts and continuations

`media upload` takes 1 to 50 files, checks their signature, extension and size, and returns the committed media ids. Images (JPEG, PNG, GIF, WebP, AVIF) are limited to 20 MiB, video (MP4, WebM) to 100 MiB. Except for a GIF, which keeps its animation, the CLI encodes an image's WebP sizes locally with the optional `sharp` dependency; without it the upload still succeeds and renditions stay `pending`.

`export` saves a CSV; `--overwrite` replaces a file. A report also takes `--format html`, a printable page. Over MCP, `scalius_read` of `dashboard.reports.export` with `inline: true` returns a report of up to 64 KiB in `artifact.text` (`{"untrusted": ...}` for a report that names customers).

`operations run` carries what MCP cannot: `--file field=@path` for multipart fields, `--file <path>` for raw uploads and `--save <path>` for artifact answers. A hosted continuation opens a one-time page on `127.0.0.1` that hands its fields to the target; they never appear in a URL, argument, output, cache or credential file.

## CI

Set `SCALIUS_SERVER` and `SCALIUS_TOKEN` (a personal access token); nothing is written to disk.
