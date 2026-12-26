/** @jsxImportSource @scalius/plugin-sdk/storefront */
// The chat button over the store's public pages. The store draws its box, above its own bars and beside other apps'
// buttons; this draws what is in it.
import { componentFor, defineStorefront, Island, t } from "@scalius/plugin-sdk/storefront";

const Contact = componentFor(["float.button"], ({ context }) => {
  const number = String(context.app?.settings.whatsapp ?? "").replace(/\D/g, "");
  // Without a number there is nothing to show, and no box.
  if (!number) return null;
  const words = t(context, { en: "Chat with us", bn: "আমাদের সঙ্গে চ্যাট করুন" });
  return (
    <Island name="contact" hydrate="idle">
      <a class="acme-chat" href={`https://wa.me/${number}`} rel="noopener">
        <span class="acme-chat-icon" aria-hidden="true">✆</span>
        <span class="acme-chat-words">{words}</span>
      </a>
      <section class="acme-chat-panel" hidden>
        <h2>{words}</h2>
        <p>{t(context, { en: "A person answers on WhatsApp, usually within an hour.", bn: "হোয়াটসঅ্যাপে একজন মানুষ উত্তর দেন, সাধারণত এক ঘণ্টার মধ্যে।" })}</p>
        <a href={`https://wa.me/${number}`} rel="noopener">{t(context, { en: "Open WhatsApp", bn: "হোয়াটসঅ্যাপ খুলুন" })}</a>
      </section>
    </Island>
  );
});

export default defineStorefront({ components: { contact: Contact } });
