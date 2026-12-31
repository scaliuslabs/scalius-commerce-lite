#!/usr/bin/env node
// End-to-end check of the built extension against a local stack: loads dist/
// into Playwright's Chromium, signs in through the real OAuth flow (the
// dashboard's consent page), chats with a real model through the store's chat
// route, and drives the dashboard's chat button. Local only: it refuses any
// API or dashboard that is not localhost. Costs model tokens.
//
//   node apps/chrome-extension/scripts/e2e.mjs --api http://localhost:9787 --admin http://localhost:9173
//     [--state .wrangler/<dir>] [--email admin@local.scalius.test --password ...] [--headed]
//     [--only connect,read,...] [--out <dir>]
// Before it: save an OpenRouter key in Apps, AI assistant, and turn the app on.
// Approving the connection needs the owner's two-step verification: a local
// admin without it gets TOTP turned on (secret saved in the --state folder).
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const { values: options } = parseArgs({
  options: {
    api: { type: "string" },
    admin: { type: "string" },
    email: { type: "string", default: process.env.LOCAL_ADMIN_EMAIL ?? "admin@local.scalius.test" },
    password: { type: "string", default: process.env.LOCAL_ADMIN_PASSWORD ?? "amber-lantern-4821" },
    headed: { type: "boolean", default: false },
    only: { type: "string" },
    out: { type: "string" },
    state: { type: "string", default: ".wrangler/state" },
  },
});
for (const key of ["api", "admin"]) {
  const url = new URL(options[key] ?? "");
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") throw new Error(`--${key} must be a local stack`);
}
const API = new URL(options.api).origin;
const ADMIN = new URL(options.admin).origin;
const dist = fileURLToPath(new URL("../dist", import.meta.url));
const out = options.out ?? mkdtempSync(join(tmpdir(), "scalius-chat-e2e-"));
mkdirSync(out, { recursive: true });
// The stack's --state folder (relative to the repo root): the TOTP secret this
// script gives the local admin lives beside that stack's database.
const stateDir = fileURLToPath(new URL(`../../../${options.state.replace(/^\.\//, "")}/`, import.meta.url));
const only = options.only ? new Set(options.only.split(",")) : null;
const results = [];
/** The dashboard's chat button carries the name of the app that turned the chat on (plugins/assistant). */
const CHAT_BUTTON = "AI assistant";

function log(message) {
  console.log(`[e2e] ${message}`);
}

async function step(name, run) {
  if (only && !only.has(name)) return;
  const started = Date.now();
  try {
    await run();
    results.push({ name, ok: true });
    log(`PASS ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    log(`FAIL ${name}: ${error instanceof Error ? error.stack : error}`);
    await Promise.all(context.pages().map((page, index) => page.screenshot({ path: join(out, `${name}-fail-${index}.png`) }).catch(() => {})));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const profile = mkdtempSync(join(tmpdir(), "scalius-chat-profile-"));
const context = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: !options.headed,
  viewport: { width: 1280, height: 860 },
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
const consoleErrors = [];
context.on("page", (page) => {
  page.on("console", (message) => {
    // The MCP client's optional GET stream is answered 405 by design (Streamable HTTP).
    if (message.type() === "error" && !/status of 405/.test(message.text())) consoleErrors.push(`${page.url()}: ${message.text()}`);
  });
  page.on("pageerror", (error) => consoleErrors.push(`${page.url()}: ${error.stack ?? error.message}`));
});

const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
const extensionId = new URL(worker.url()).host;
log(`extension ${extensionId}, screenshots in ${out}`);

let panel;
// A new code each run, so "does it exist" proves this run created it.
const DISCOUNT_CODE = `CHAT${Date.now().toString(36).toUpperCase()}`;

/** Sends one message in the panel and waits for the turn to end; returns what the turn added to the transcript. */
async function chat(text, { timeout = 180_000 } = {}) {
  const box = panel.getByRole("textbox", { name: "Message" });
  await box.fill(text);
  await box.press("Enter");
  await panel.getByRole("button", { name: "Stop" }).waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
  await panel.getByRole("button", { name: "Send" }).waitFor({ state: "visible", timeout });
  const saved = await worker.evaluate(async (api) => (await chrome.storage.local.get(`chat:${api}`))[`chat:${api}`] ?? [], API);
  const lastUser = saved.map((message) => message.role).lastIndexOf("user");
  const turn = saved.slice(lastUser);
  const tools = turn.flatMap((message) => message.tool_calls?.map((call) => call.function.name) ?? []);
  const answer = turn.filter((message) => message.role === "assistant" && message.content).map((message) => message.content).join("\n");
  const toolErrors = turn.filter((message) => message.role === "tool" && message.content.startsWith("Error:")).map((message) => message.content.slice(0, 300));
  const alert = await panel.getByRole("alert").allTextContents();
  log(`  asked: ${text}\n        tools: ${tools.join(", ") || "(none)"}\n        answer: ${answer.replace(/\s+/g, " ").slice(0, 400)}${toolErrors.length ? `\n        tool errors: ${toolErrors.join(" | ")}` : ""}${alert.length ? `\n        alert: ${alert.join(" | ")}` : ""}`);
  return { saved, turn, tools, answer, toolErrors, alert };
}

/** The open panels, and whether the tab in front may show one and has a lit icon. */
async function panelState() {
  return worker.evaluate(async () => {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] });
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const { enabled } = await chrome.sidePanel.getOptions({ tabId: tab.id });
    return { panels: contexts.map((entry) => entry.documentId), enabled, icon: await chrome.action.isEnabled(tab.id) };
  });
}

/** Waits until Chrome shows the extension's side panel. */
async function panelOpened() {
  for (let tries = 0; tries < 50; tries += 1) {
    if ((await panelState()).panels.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the extension did not open the side panel");
}

/** RFC 6238 code (SHA-1, 6 digits, 30 s) for a base32 secret. */
function totp(secret, now = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function authPost(path, data) {
  const response = await context.request.post(`${ADMIN}/api/auth${path}`, { data, headers: { Origin: ADMIN } });
  const body = await response.json().catch(() => null);
  assert(response.ok(), `${path} failed: ${response.status()} ${JSON.stringify(body)}`);
  return body;
}

/**
 * Signs the dashboard in with two-step verification done, which approving an
 * agent connection requires. A local admin without it gets TOTP turned on here
 * (its secret kept beside the stack's state so later runs can sign in again).
 */
async function signInWithTwoStep() {
  const secretFile = join(stateDir, "chat-e2e-totp.secret");
  let signedIn = await authPost("/sign-in/email", { email: options.email, password: options.password });
  if (!signedIn?.twoFactorRedirect) {
    const enabled = await authPost("/two-factor/enable", { password: options.password, method: "totp" });
    const secret = new URL(enabled.totpURI).searchParams.get("secret");
    writeFileSync(secretFile, secret, { mode: 0o600 });
    await authPost("/two-factor/verify-totp", { code: totp(secret), trustDevice: false });
    log("  turned on two-step verification for the local admin");
    // Turning it on does not verify this session: sign in again, with a code
    // from the next window (a used code is refused).
    await new Promise((resolve) => setTimeout(resolve, 30_000 - (Date.now() % 30_000) + 500));
    signedIn = await authPost("/sign-in/email", { email: options.email, password: options.password });
    assert(signedIn?.twoFactorRedirect, "the local admin signed in without two-step verification after turning it on");
  }
  assert(existsSync(secretFile), `the local admin has two-step verification on, but ${secretFile} has no secret for it`);
  await authPost("/two-factor/verify-totp", { code: totp(readFileSync(secretFile, "utf8").trim()), trustDevice: false });
}

await step("extension-id", async () => {
  const { CHAT_EXTENSION_ID } = await import("../../../packages/shared/src/chat-extension.ts").catch(() => ({ CHAT_EXTENSION_ID: "eggmcghcboinoebananbbekjagijgooc" }));
  assert(extensionId === CHAT_EXTENSION_ID, `loaded as ${extensionId}, expected the pinned ${CHAT_EXTENSION_ID}`);
});

await step("connect", async () => {
  await signInWithTwoStep();
  panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.getByRole("textbox", { name: "Store API address" }).fill(API);
  const consentPage = context.waitForEvent("page", { timeout: 30_000 });
  await panel.getByRole("button", { name: "Connect" }).click();
  const consent = await consentPage;
  await consent.waitForLoadState();
  log(`  consent opened at ${consent.url()}`);
  // Full access, so the write steps below can run; money and destructive ones
  // still wait for the owner's approval in the dashboard.
  await consent.getByRole("radio", { name: /Full access/ }).check({ timeout: 30_000 });
  await consent.getByRole("button", { name: "Connect", exact: true }).click();
  await panel.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 60_000 });
  const models = await panel.getByRole("combobox", { name: "Model" }).locator("option").allTextContents();
  log(`  models: ${models.join(", ")}`);
  assert(models.length > 1, "no models listed");
  await panel.screenshot({ path: join(out, "connected.png") });
});

await step("read", async () => {
  const result = await chat("How many products does my store have, and which one is the most expensive? Use the store tools.");
  assert(result.tools.length > 0, "the model used no tool");
  assert(result.answer.length > 0, "no answer");
  assert(result.alert.length === 0, `error shown: ${result.alert.join(" ")}`);
  await panel.screenshot({ path: join(out, "read.png") });
});

await step("answer", async () => {
  const result = await chat("How many orders came in during the last 30 days, and what was the revenue?");
  assert(result.tools.length > 0 && result.answer, "no tool or answer");
});

await step("photo", async () => {
  // A real PNG drawn by the browser: the store checks the file's signature.
  const png = await panel.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    canvas.getContext("2d").fillRect(0, 0, 64, 64);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  const name = `e2e-${Date.now().toString(36)}.png`;
  await panel.locator('input[type="file"]').setInputFiles({ name, mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await panel.getByRole("img", { name }).waitFor();
  await panel.screenshot({ path: join(out, "photo-attached.png") });
  const product = `Photo test ${Date.now().toString(36)}`;
  const result = await chat(`Create a draft product called "${product}", price 100, with the attached photo as its main photo. I agree to it already: do the dry run, then apply it in the same turn.`);
  const mediaId = result.turn[0]?.content.match(/"mediaId":"([^"]+)"/)?.[1];
  assert(mediaId, `the message carries no media id: ${result.alert.join(" ")}`);
  const read = async (path) => {
    const response = await context.request.get(`${ADMIN}/api/v1/admin/${path}`);
    assert(response.ok(), `${path}: HTTP ${response.status()}`);
    return (await response.json()).data;
  };
  assert((await read(`media/${mediaId}`)).file.filename === name, "the photo is not in the store's Files");
  const usage = JSON.stringify(await read(`media/${mediaId}/usage`));
  assert(usage.includes(product), `the product does not use the photo: ${usage.slice(0, 300)}`);
  await panel.screenshot({ path: join(out, "photo-sent.png") });
});

await step("workspace", async () => {
  const name = `prices-${Date.now().toString(36)}.csv`;
  await panel.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from('name,price\n"Shirt, red",120\nCap,30\n') });
  await panel.getByRole("list", { name: "Attached files" }).getByText(name).waitFor();
  const result = await chat("With bash: read every product of the store into a file with store read --all and count its rows. Then add up the prices in the attached CSV. Write out/check.csv with the header products,csv_total and one row holding those two numbers.");
  assert(result.tools.includes("bash"), "the model did not use the shell");
  const scripts = result.turn.flatMap((message) => message.tool_calls?.map((call) => call.function.arguments) ?? []).join("\n");
  assert(/store read [^\n]*--all/.test(scripts), "the model did not read the list with store read --all");
  const products = (await (await context.request.get(`${ADMIN}/api/v1/admin/products?limit=1`)).json()).data.pagination.total;
  await panel.getByRole("button", { name: "Download check.csv" }).waitFor({ timeout: 5000 });
  const [download] = await Promise.all([panel.waitForEvent("download"), panel.getByRole("button", { name: "Download check.csv" }).click()]);
  const [, row] = readFileSync(await download.path(), "utf8").trim().split(/\r?\n/);
  assert(row === `${products},150`, `the file says ${row}, expected ${products},150`);
  await panel.screenshot({ path: join(out, "workspace.png") });
});

await step("write-dry-run", async () => {
  const result = await chat(`Create a discount code ${DISCOUNT_CODE} for 10% off the whole order. Do a dry run first and show me what it would do; do not apply it yet.`);
  assert(result.tools.length > 0, "no tool used");
  assert(result.answer, "no answer");
  await panel.screenshot({ path: join(out, "write-dry-run.png") });
});

await step("write-apply", async () => {
  const result = await chat("Yes, apply it now.");
  assert(result.tools.length > 0, "no tool used");
  // Approve every approval link the panel shows (a corrected call asks again), up to three.
  const approved = new Set();
  for (let round = 0; round < 3; round += 1) {
    const hrefs = await panel.getByRole("link", { name: /approve in the dashboard/ }).evaluateAll((links) => links.map((link) => link.href));
    const fresh = hrefs.filter((href) => !approved.has(href));
    log(`  approval links shown: ${hrefs.length}, new: ${fresh.length}`);
    if (fresh.length === 0) break;
    for (const href of fresh) {
      assert(href.startsWith(ADMIN), `approval link leaves the dashboard: ${href}`);
      const approval = await context.newPage();
      await approval.goto(href);
      await approval.getByRole("button", { name: /^Approve/ }).first().click({ timeout: 30_000 });
      await approval.waitForTimeout(1500);
      await approval.screenshot({ path: join(out, `approved-${approved.size}.png`) });
      await approval.close();
      approved.add(href);
    }
    await chat("I approved it in the dashboard. Finish applying it.");
  }
  assert(approved.size > 0, "no approval link was shown for a money change");
  const check = await chat(`Does the discount code ${DISCOUNT_CODE} exist now? Answer yes or no and show its status.`);
  assert(/yes/i.test(check.answer), "the code was not created");
  await panel.screenshot({ path: join(out, "write-apply.png") });
});

await step("refresh", async () => {
  await worker.evaluate(async (api) => {
    const key = `store:${api}`;
    const connection = (await chrome.storage.local.get(key))[key];
    connection.tokens.expiresAt = Date.now() - 1000;
    await chrome.storage.local.set({ [key]: connection });
  }, API);
  const before = await worker.evaluate(async (api) => (await chrome.storage.local.get(`store:${api}`))[`store:${api}`].tokens.refreshToken, API);
  const result = await chat("Name one product category in the store.");
  const after = await worker.evaluate(async (api) => (await chrome.storage.local.get(`store:${api}`))[`store:${api}`].tokens, API);
  assert(after && after.refreshToken !== before && after.expiresAt > Date.now(), "the token was not refreshed");
  assert(result.answer, "no answer after the refresh");
});

await step("model-switch", async () => {
  const select = panel.getByRole("combobox", { name: "Model" });
  const values = await select.locator("option").evaluateAll((options) => options.map((option) => option.value));
  const cheap = values.find((value) => value.includes("haiku")) ?? values[1];
  await select.selectOption(cheap);
  const result = await chat("Reply with the single word: pong");
  assert(/pong/i.test(result.answer), `unexpected answer from ${cheap}`);
});

await step("every-model", async () => {
  const select = panel.getByRole("combobox", { name: "Model" });
  const values = await select.locator("option").evaluateAll((options) => options.map((option) => option.value));
  const failures = [];
  for (const value of values) {
    await panel.getByRole("button", { name: "New chat" }).click();
    await panel.getByText("Ask about your store").waitFor(); // the chat before it is put away first
    await select.selectOption(value);
    const result = await chat("How many orders did my store get today? Use the store tools.");
    if (result.tools.length === 0 || !result.answer || result.alert.length) failures.push(`${value}: ${result.alert.join(" ") || "no tool or answer"}`);
  }
  await select.selectOption(values[0]);
  assert(failures.length === 0, failures.join("\n"));
});

await step("stop", async () => {
  const box = panel.getByRole("textbox", { name: "Message" });
  const before = await panel.evaluate(() => document.body.innerText.length);
  await box.fill("Without using any tool, write a 1500-word story about a small shop in Dhaka.");
  await box.press("Enter");
  const stop = panel.getByRole("button", { name: "Stop" });
  await stop.waitFor({ timeout: 10_000 });
  // Press Stop once a few hundred characters of the story have streamed in.
  await panel.waitForFunction((start) => document.body.innerText.length > start + 400, before, { timeout: 30_000 });
  await stop.click();
  await panel.getByRole("button", { name: "Send" }).waitFor({ timeout: 5000 });
  const saved = await worker.evaluate(async (api) => (await chrome.storage.local.get(`chat:${api}`))[`chat:${api}`] ?? [], API);
  const last = saved.at(-1);
  log(`  after stop, last saved message: ${last?.role} ${(last?.content ?? "").slice(0, 80)}`);
  const unanswered = saved.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? [])
    .filter((id) => !saved.some((message) => message.role === "tool" && message.tool_call_id === id));
  assert(unanswered.length === 0, `stopping left tool calls without results: ${unanswered.join(", ")}`);
  const next = await chat("Never mind. Reply with the single word: ok");
  assert(next.alert.length === 0 && /ok/i.test(next.answer), "the chat did not go on after a stop");
  const alert = await panel.getByRole("alert").allTextContents();
  assert(alert.length === 0, `stopping showed an error: ${alert.join(" ")}`);
});

await step("persist-and-new-chat", async () => {
  await panel.reload();
  await panel.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 30_000 });
  const restored = await panel.locator("[data-markdown]").count();
  assert(restored > 0, "the conversation was not restored after reopening");
  await panel.getByRole("button", { name: "New chat" }).click();
  await panel.getByText("Ask about your store").waitFor();
  const history = panel.getByRole("region", { name: "History" });
  await panel.getByRole("button", { name: "History", exact: true }).click();
  await history.locator("time").first().click();
  await history.waitFor({ state: "detached" });
  assert(await panel.locator("[data-markdown]").count() === restored, "History did not bring the chat back as it was");
  await panel.getByRole("button", { name: "New chat" }).click();
  await panel.getByRole("button", { name: "History", exact: true }).click();
  await history.getByRole("listitem").first().waitFor();
  const chats = await history.getByRole("listitem").count();
  await history.getByRole("button", { name: /^Delete / }).first().click();
  await history.getByRole("button", { name: "Delete", exact: true }).click();
  await panel.waitForFunction((before) => document.querySelectorAll("section li").length === before - 1, chats, { timeout: 5000 });
  await history.getByRole("button", { name: "Close history" }).click();
});

await step("dashboard-button", async () => {
  const dashboard = await context.newPage();
  await dashboard.goto(`${ADMIN}/admin`);
  await dashboard.getByRole("button", { name: CHAT_BUTTON }).waitFor({ timeout: 30_000 });
  await dashboard.getByRole("button", { name: CHAT_BUTTON }).click();
  await panelOpened();
  assert(await dashboard.getByRole("dialog").count() === 0, "the setup dialog opened although the extension is installed");
  await dashboard.screenshot({ path: join(out, "dashboard-button.png") });
  await dashboard.close();
});

// Only the dashboard's and the storefront's tabs have the panel; another site hides it and coming back keeps it.
await step("store-tabs", async () => {
  const platform = (await (await fetch(`${API}/api/v1/platform`)).json()).data;
  const storefront = new URL(platform.storefrontUrl).origin;
  await context.route(`${storefront}/**`, (route) => route.fulfill({ contentType: "text/html", body: "<title>Storefront</title>" }));
  await context.route("https://elsewhere.example/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>Elsewhere</title>" }));
  const expectTab = async (name, page, enabled) => {
    await page.bringToFront();
    await page.waitForTimeout(400);
    const state = await panelState();
    assert(state.enabled === enabled && state.icon === enabled, `${name}: ${JSON.stringify(state)}`);
    return state;
  };
  const dashboard = await context.newPage();
  await dashboard.goto(`${ADMIN}/admin`);
  await dashboard.getByRole("button", { name: CHAT_BUTTON }).click({ timeout: 30_000 });
  await panelOpened();
  const shop = await context.newPage();
  await shop.goto(`${storefront}/`);
  const elsewhere = await context.newPage();
  await elsewhere.goto("https://elsewhere.example/");
  const opened = await expectTab("dashboard", dashboard, true);
  await expectTab("another site", elsewhere, false);
  await expectTab("storefront", shop, true);
  const back = await expectTab("back on the dashboard", dashboard, true);
  assert(opened.panels.length === 1 && back.panels[0] === opened.panels[0], "the dashboard's panel did not survive the tab switch");
  await dashboard.goto("https://elsewhere.example/left");
  const left = await expectTab("the dashboard's tab after leaving", dashboard, false);
  assert(left.panels.length === 0, "the panel stayed open after its tab left the store");
  for (const page of [dashboard, shop, elsewhere]) await page.close();
});

// The dashboard's and the storefront's panels share the store's chat: one answers at a time, the other follows.
await step("two-panels", async () => {
  const second = await context.newPage();
  await second.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const box = second.getByRole("textbox", { name: "Message" });
  await box.waitFor({ timeout: 30_000 });
  const key = `chat:${API}`;
  await panel.evaluate((name) => { void navigator.locks.request(name, () => new Promise((release) => { window.endTurn = release; })); }, key);
  await worker.evaluate((name) => chrome.storage.local.set({ [name]: [{ role: "user", content: "Asked in the first panel" }] }), key);
  await second.getByText("Asked in the first panel").waitFor({ timeout: 5000 });
  await box.fill("Asked too early");
  await box.press("Enter");
  await second.getByRole("alert").getByText("answering in another tab").waitFor({ timeout: 5000 });
  assert(await box.inputValue() === "Asked too early", "the refused message was lost");
  await panel.evaluate(() => window.endTurn());
  await panel.getByRole("button", { name: "New chat" }).click();
  await second.getByText("Asked in the first panel").waitFor({ state: "detached", timeout: 5000 });
  await second.close();
});

// A store off localhost: Connect reads its addresses, then Chrome asks for its three hosts while the click still counts.
await step("host-permissions", async () => {
  const page = await context.newPage();
  await context.route("https://api.shop.example/**", (route) => route.fulfill({
    json: { data: { dashboardUrl: "https://admin.shop.example", storefrontUrl: "https://shop.example" } },
    headers: { "Access-Control-Allow-Origin": `chrome-extension://${extensionId}` },
  }));
  await page.addInitScript(() => {
    const request = chrome.permissions.request.bind(chrome.permissions);
    chrome.permissions.request = (wanted) => {
      window.asked = wanted.origins;
      window.outcome = "waiting";
      return request(wanted).then((granted) => { window.outcome = `granted: ${granted}`; return granted; }, (error) => { window.outcome = String(error); throw error; });
    };
  });
  await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  const store = page.getByRole("combobox", { name: "Store" });
  await store.or(page.getByRole("textbox", { name: "Store API address" })).first().waitFor({ timeout: 10_000 });
  if (await store.count()) await store.selectOption("+");
  await page.getByRole("textbox", { name: "Store API address" }).fill("api.shop.example");
  await page.getByRole("button", { name: "Connect" }).click();
  await page.waitForFunction(() => window.asked, null, { timeout: 10_000 });
  await page.waitForTimeout(500);
  const { asked, outcome } = await page.evaluate(() => ({ asked: window.asked, outcome: window.outcome }));
  log(`  asked for ${asked.join(", ")}: ${outcome}`);
  assert(asked.join() === "https://api.shop.example/*,https://admin.shop.example/*,https://shop.example/*", `asked for ${asked}`);
  assert(!/gesture/i.test(outcome), outcome);
  await page.close();
});

await step("disconnect", async () => {
  await panel.getByRole("button", { name: "Disconnect this store" }).click();
  await panel.getByRole("textbox", { name: "Store API address" }).waitFor({ timeout: 10_000 });
  const left = await worker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith("store:")));
  assert(left.length === 0, `connections left: ${left.join(", ")}`);
});

// Installed but not connected here: the button opens the panel with this store's address filled in.
await step("dashboard-button-connect", async () => {
  const dashboard = await context.newPage();
  await dashboard.goto(`${ADMIN}/admin`);
  await dashboard.getByRole("button", { name: CHAT_BUTTON }).click({ timeout: 30_000 });
  await panelOpened();
  const offers = () => worker.evaluate(async () => Object.values(await chrome.storage.session.get(null)));
  for (let tries = 0; tries < 50 && !(await offers()).includes(API); tries += 1) await dashboard.waitForTimeout(100);
  assert((await offers()).includes(API), `the store's address was not offered: ${JSON.stringify(await offers())}`);
  await dashboard.reload();
  await dashboard.waitForTimeout(500);
  assert((await panelState()).panels.length === 1, "the connect form closed when the dashboard reloaded");
  assert(await dashboard.getByRole("dialog").count() === 0, "the setup dialog opened although the extension is installed");
  await dashboard.close();
});

// Without the extension: the dialog, and a download anyone can fetch.
await step("dashboard-button-setup", async () => {
  const browser = await chromium.launch({ channel: "chromium", headless: !options.headed });
  try {
    const plain = await browser.newContext({ viewport: { width: 1280, height: 860 }, storageState: await context.storageState() });
    const dashboard = await plain.newPage();
    await dashboard.goto(`${ADMIN}/admin`);
    await dashboard.getByRole("button", { name: CHAT_BUTTON }).click({ timeout: 30_000 });
    const dialog = dashboard.getByRole("dialog");
    const address = await dialog.getByRole("textbox", { name: "Store API address" }).inputValue({ timeout: 10_000 });
    assert(address === API, `the dialog shows ${address}, expected ${API}`);
    await dashboard.screenshot({ path: join(out, "dashboard-setup-dialog.png") });
    const [download] = await Promise.all([dashboard.waitForEvent("download"), dialog.getByRole("link", { name: "Download" }).click()]);
    assert(download.suggestedFilename() === "scalius-chat.zip", `downloaded ${download.suggestedFilename()}`);
    await download.saveAs(join(out, "scalius-chat.zip"));
    const signedOut = await fetch(`${ADMIN}/scalius-chat.zip`);
    assert(signedOut.ok && signedOut.headers.get("content-type") === "application/zip", `signed out: HTTP ${signedOut.status}`);
  } finally {
    await browser.close();
  }
});

await context.close();
rmSync(profile, { recursive: true, force: true });
const failed = results.filter((result) => !result.ok);
if (consoleErrors.length) log(`console errors:\n  ${[...new Set(consoleErrors)].slice(0, 30).join("\n  ")}`);
log(`${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((result) => result.name).join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
