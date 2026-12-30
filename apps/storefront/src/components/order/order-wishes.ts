/**
 * A buyer's wish for a parcel on its way (OrderWishes.astro), answered where it was pressed: "We'll call you first ·
 * Undo". The form's own post without a script; here the same message is sent in place. It is a message to the shop, so
 * it is taken back as one: Undo sends that the day is fine after all, or that no call is needed.
 */
import { newClientMessageKey } from "@/lib/account-inbox";
import { holdBusy } from "@/lib/busy";
import { redraw } from "@/lib/redraw";
import { sendConversationMessage, showSentMessage } from "@/components/conversation/conversation-form";

export function bindOrderWishes(): void {
  for (const root of document.querySelectorAll<HTMLElement>("[data-order-wishes]")) bind(root);
}

function bind(root: HTMLElement): void {
  const said = root.querySelector<HTMLElement>("[data-wish-said]");
  if (!said) return;
  let sending = false;
  /** The message a key was made for: a failed send is repeated with it, another message takes its own. */
  let keyed = "";

  const say = (text: string, tone: "answer" | "error", ...after: HTMLElement[]) => {
    said.classList.toggle("text-destructive", tone === "error");
    said.classList.toggle("text-foreground", tone !== "error");
    said.hidden = text === "";
    redraw(said, after.length > 0 ? [`${text} · `, ...after] : [text]);
  };
  const offer = (open: boolean) => {
    for (const wish of root.querySelectorAll<HTMLElement>("[data-wish]")) {
      wish.hidden = !open;
      if (wish instanceof HTMLDetailsElement) wish.open = false;
    }
  };

  /** Sends one message with the form's own fields; true once the shop has it. */
  const send = async (form: HTMLFormElement, message: string, pressed: HTMLElement): Promise<boolean> => {
    if (sending) return false;
    sending = true;
    const done = holdBusy(pressed);
    const key = form.querySelector<HTMLInputElement>('input[name="clientMessageKey"]')!;
    if (keyed && keyed !== message) key.value = newClientMessageKey();
    keyed = message;
    const data = new FormData(form);
    data.set("body", message);
    const sent = await sendConversationMessage(form.action, data);
    done();
    sending = false;
    if (!sent.ok) {
      say(sent.shopWords, "error");
      return false;
    }
    key.value = newClientMessageKey();
    keyed = "";
    const list = document.getElementById("orderConversationMessages");
    if (list) showSentMessage(list, sent.answer);
    return true;
  };

  root.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement;
    const pressed = (event as SubmitEvent).submitter;
    if (!form.matches("[data-wish-form]") || !(pressed instanceof HTMLButtonElement)) return;
    event.preventDefault();
    void send(form, pressed.value, pressed).then((sent) => {
      if (!sent) return;
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "link press-area font-semibold text-foreground";
      undo.textContent = said.dataset.undo ?? "";
      undo.addEventListener("click", () => {
        void send(form, form.dataset.takesBack ?? "", undo).then((back) => {
          if (!back) return;
          say("", "answer");
          offer(true);
          root.querySelector<HTMLElement>("[data-wish] summary")?.focus({ preventScroll: true });
        });
      });
      offer(false);
      say(pressed.dataset.wishAnswer ?? "", "answer", undo);
      // The pressed button is gone: the keyboard goes on where the answer stands.
      undo.focus({ preventScroll: true });
    });
  });
}
