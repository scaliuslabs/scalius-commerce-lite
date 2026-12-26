// A gallery-only app (dev and test, never bundled into a build) for the floating slots, installed as three
// (float-app-extension.ts): a chat button whose island opens a panel, a bar and a dialog. Inside the button something
// asks for the whole window (`position: fixed; inset: 0`), as an app might by mistake: the store's box holds it.
// test-support/float-slots.browser.mjs draws the pages with it. Written with the SDK's JSX runtime directly.
import { Island, defineStorefront, type ComponentProps } from "../../../../packages/plugin-sdk/src/storefront/index";
import { jsx, type Renderable } from "../../../../packages/plugin-sdk/src/storefront/jsx-runtime";

/** The SDK's components take their own props; `jsx` takes any. */
const island = Island as unknown as (props: Record<string, unknown>) => Renderable;
const words = (props: ComponentProps, en: string, bn: string) => props.context.store.language === "bn" ? bn : en;

const Chat = (props: ComponentProps) => jsx(island, {
  name: "float",
  hydrate: "load",
  children: [
    jsx("a", { class: "gf-button", href: "/pages/help", children: [
      jsx("span", { class: "gf-icon", "aria-hidden": "true", children: "?" }),
      jsx("span", { class: "gf-words", children: words(props, "Chat with our shop", "আমাদের দোকানের সঙ্গে চ্যাট করুন") }),
    ] }),
    jsx("div", { class: "gf-panel", hidden: true, children: [jsx("p", { children: words(props, "We answer within an hour.", "আমরা এক ঘণ্টার মধ্যে উত্তর দিই।") }), jsx("button", { type: "button", children: "Start" })] }),
    jsx("div", { class: "gf-window", "aria-hidden": "true" }),
  ],
});

const Strip = (props: ComponentProps) => jsx("p", { class: "gf-strip", children: words(props, "Free delivery over 2,000 taka this week", "এই সপ্তাহে ২,০০০ টাকার বেশি অর্ডারে ডেলিভারি ফ্রি") });

const Hello = (props: ComponentProps) => jsx(island, {
  name: "float",
  children: [jsx("h2", { children: words(props, "Ten percent off", "দশ শতাংশ ছাড়") }), jsx("a", { href: "/collections/all", children: words(props, "See the offers", "অফার দেখুন") })],
});

export default defineStorefront({ components: { chat: Chat, strip: Strip, hello: Hello } });
