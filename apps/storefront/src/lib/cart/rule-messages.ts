// What a store app's rule says on the cart page, under its line and above the checkout action: loaded with the first
// refusal (refusal-words.ts), never with the page.
import { escapeHtml } from "@scalius/shared/html-escape";
import { redraw } from "@/lib/redraw";
import type { CartRuleError } from "@/lib/api/orders";
import type { CartRuleErrorGroups } from "./rule-errors";

/** A line's rules under its controls (the cart lines are an HTML string). */
export function renderCartLineRuleErrors(errors: readonly CartRuleError[], id: string): string {
  const messages = errors.map(({ message }) => message).filter(Boolean);
  if (messages.length === 0) return "";
  return `<ul id="${escapeHtml(id)}" class="mt-tie space-y-0.5 text-sm font-normal text-destructive" data-cart-line-rule-errors data-part="line-rule">${messages
    .map((message) => `<li>${escapeHtml(message)}</li>`)
    .join("")}</ul>`;
}

/**
 * Fills the banner above the checkout action: "This order can't be placed
 * yet.", the whole-cart rules, and a pointer to the lines when a rule is on
 * one. Hidden when nothing blocks. Returns whether it shows.
 */
export function fillCartRuleBanner(
  banner: HTMLElement,
  groups: CartRuleErrorGroups,
  copy: { cartRulesBlockedText: string; reviewCartItemsText: string },
): boolean {
  const onLines = Object.keys(groups.lines).length > 0;
  const blocked = onLines || groups.cart.length > 0;
  banner.classList.toggle("hidden", !blocked);
  if (!blocked) {
    redraw(banner, []);
    return false;
  }

  const heading = document.createElement("p");
  heading.className = "font-semibold";
  heading.textContent = copy.cartRulesBlockedText;
  const says: HTMLElement[] = [heading];

  const messages = groups.cart.map(({ message }) => message).filter(Boolean);
  if (messages.length > 0) {
    const list = document.createElement("ul");
    list.className = "mt-tie list-disc space-y-0.5 ps-inside";
    for (const message of messages) {
      const item = document.createElement("li");
      item.textContent = message;
      list.append(item);
    }
    says.push(list);
  }
  if (onLines) {
    const pointer = document.createElement("p");
    pointer.className = "mt-tie";
    pointer.textContent = copy.reviewCartItemsText;
    says.push(pointer);
  }
  redraw(banner, says);
  return true;
}
