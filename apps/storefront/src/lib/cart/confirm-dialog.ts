/**
 * The storefront's confirmation dialog: before an app's choice is taken (a
 * line input option's `confirm`: the app's agreement, an "I agree" tick box
 * and Go back / Confirm), and before a step the buyer can't undo (removing a
 * review: no tick box, focus starts on Go back). It is labelled by its title
 * and described by its text; the page behind is inert while it is open (a
 * modal `<dialog>`), so focus stays inside; Escape and Go back answer false
 * and record nothing; Confirm stays off until the box (when there is one) is
 * ticked. Focus returns to what opened it. Loaded only when it is needed.
 */
import { cartLineInputCopy } from "@/lib/cart-line-input-copy";

export interface ConfirmChoiceWords {
  title: string;
  /** The agreement, shown whole (the app's words in the buyer's language). */
  text: string;
  /** The tick box's words; without them there is no box and Confirm is on. */
  agree?: string;
  goBack: string;
  confirm: string;
  /** The items the agreement is taken for (Place order with undecided lines), under a heading. */
  items?: { heading: string; names: readonly string[] };
}

let sequence = 0;

/** The theme's words for one of the dialog's labels on this page (`#privateLabels`, the cart page's), if it set them. */
function themeLabel(doc: Document, key: "dialog.goBack" | "dialog.confirm"): string | undefined {
  try {
    const words = (JSON.parse(doc.getElementById("privateLabels")?.textContent || "{}") as Record<string, unknown>)[key];
    return typeof words === "string" ? words : undefined;
  } catch {
    return undefined;
  }
}

/** Asks for an app choice's confirmation in the page's language (the host's words where the app gave none). */
export function confirmCartChoice(confirm: { text: string; title?: string; agree?: string }, opener?: HTMLElement): Promise<boolean> {
  const copy = cartLineInputCopy();
  return confirmLineChoice({
    title: confirm.title ?? copy.confirmTitle,
    text: confirm.text,
    agree: confirm.agree ?? copy.agree,
    goBack: copy.goBack,
    confirm: copy.confirm,
  }, document, opener);
}

/** Asks the buyer; resolves true only when they ticked the box and confirmed. The page's theme words its two actions, every dialog alike. */
export function confirmLineChoice(words: ConfirmChoiceWords, doc: Document = document, from?: HTMLElement): Promise<boolean> {
  // Focus returns to the control that asked (a select the buyer changed), else to what had it.
  const opener = from ?? (doc.activeElement instanceof HTMLElement ? doc.activeElement : null);
  const id = `scalius-confirm-${++sequence}`;
  const dialog = doc.createElement("dialog");
  dialog.setAttribute("aria-labelledby", `${id}-title`);
  dialog.setAttribute("aria-describedby", `${id}-text`);
  dialog.dataset.cartLineConfirm = "";
  // The private pages' anatomy: a theme's tokens reach the dialog by these hooks (never a stylesheet).
  dialog.dataset.private = "dialog";
  dialog.className = "m-auto w-[min(32rem,calc(100vw-2rem))] rounded-card border border-border bg-background p-0 text-foreground shadow-float backdrop:bg-black/50";

  const form = doc.createElement("form");
  form.method = "dialog";
  form.className = "grid gap-4 p-5";
  const title = doc.createElement("h2");
  title.id = `${id}-title`;
  title.className = "type-group text-foreground";
  title.textContent = words.title;
  title.dataset.part = "dialog-title";
  const text = doc.createElement("p");
  text.id = `${id}-text`;
  text.className = "whitespace-pre-line text-sm text-muted-foreground";
  text.textContent = words.text;
  text.dataset.part = "dialog-text";
  const label = words.agree === undefined ? null : doc.createElement("label");
  const box = label ? doc.createElement("input") : null;
  if (label && box) {
    label.className = "flex min-h-11 cursor-pointer items-start gap-3 text-sm font-normal text-foreground";
    label.dataset.part = "dialog-agree";
    box.type = "checkbox";
    box.className = "mt-0.5 size-5 shrink-0 accent-primary";
    const agree = doc.createElement("span");
    agree.textContent = words.agree!;
    label.append(box, agree);
  }
  const items = words.items && words.items.names.length > 0 ? doc.createElement("div") : null;
  if (items && words.items) {
    items.className = "grid gap-1 text-sm text-foreground";
    const heading = doc.createElement("p");
    heading.className = "font-normal";
    heading.textContent = words.items.heading;
    const list = doc.createElement("ul");
    list.className = "list-disc ps-5 text-muted-foreground";
    for (const name of words.items.names) {
      const entry = doc.createElement("li");
      entry.textContent = name;
      list.append(entry);
    }
    items.append(heading, list);
  }
  const actions = doc.createElement("div");
  // Go back, then Confirm, in the markup and on screen: side by side where both fit, stacked where they do not, each
  // across the dialog on a phone with Confirm at the bottom, nearest the thumb. No reordering: Tab reads what is drawn.
  // Their words wrap, never cut. Focus still starts on the tick box, else Go back.
  actions.className = "flex flex-wrap justify-end gap-2";
  actions.dataset.part = "dialog-actions";
  const back = doc.createElement("button");
  back.type = "button";
  back.className = "min-h-11 rounded-button border border-border px-4 py-2 text-center text-sm font-semibold text-foreground hover:bg-muted max-sm:grow";
  back.textContent = themeLabel(doc, "dialog.goBack") ?? words.goBack;
  back.dataset.part = "dialog-back";
  back.dataset.control = "action";
  const confirm = doc.createElement("button");
  confirm.type = "submit";
  confirm.disabled = box !== null;
  confirm.className = "min-h-11 rounded-button bg-primary px-4 py-2 text-center text-sm font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50 max-sm:grow";
  confirm.textContent = themeLabel(doc, "dialog.confirm") ?? words.confirm;
  confirm.dataset.part = "dialog-confirm";
  actions.append(back, confirm);
  form.append(title, text);
  if (items) form.append(items);
  if (label) form.append(label);
  form.append(actions);
  dialog.append(form);

  return new Promise<boolean>((resolve) => {
    let agreed = false;
    const finish = () => {
      dialog.remove();
      opener?.focus?.();
      resolve(agreed);
    };
    box?.addEventListener("change", () => { confirm.disabled = !box.checked; });
    back.addEventListener("click", () => dialog.close());
    form.addEventListener("submit", (event) => {
      if (box && !box.checked) {
        event.preventDefault();
        return;
      }
      agreed = true;
    });
    // Escape: the dialog cancels and nothing is recorded (also where the browser's own cancel does not run).
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dialog.close();
    });
    dialog.addEventListener("close", finish, { once: true });
    doc.body.append(dialog);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    (box ?? back).focus();
  });
}
