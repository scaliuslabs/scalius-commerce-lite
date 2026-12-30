// One phone bar follows the next order form. It keeps the price and the order
// button in reach from the first screen on, and steps aside while the page's own
// order button or the form is on screen; without JavaScript the page's product
// links and forms still work. Its price is the form's own: the total once the
// form knows it, before that the price of what is chosen, times how many.
import { defineIsland } from "@scalius/plugin-sdk/island";

export default defineIsland<{ target?: string }>((element, props) => {
  const target = props?.target ? document.getElementById(props.target) : null;
  const form = target?.querySelector<HTMLFormElement>("form[data-order-form]");
  const price = element.querySelector<HTMLElement>("[data-price-current]");
  const opened = [...(price?.childNodes ?? [])];
  const follow = () => {
    if (!form || !price) return;
    const words = (selector: string) => form.querySelector(selector)?.textContent?.trim() ?? "";
    const total = words('[data-order-summary] [data-summary-row="total"] dd');
    const chosen = words("[data-order-option-price]") || words("[data-order-options] label:has(input:checked) .scalius-order-form-option-price");
    const select = form.querySelector<HTMLSelectElement>('[name="lineQuantity"]');
    const count = Number(select?.value ?? 1);
    // The form says how many in the page's own digits.
    const many = count > 1 && !total ? ` × ${select?.selectedOptions[0]?.textContent?.trim() ?? count}` : "";
    const said = total || chosen;
    price.replaceChildren(...(said ? [said] : opened), many);
    // Beside a total or another choice's price, the first old price is no longer its own.
    element.querySelectorAll<HTMLElement>("[data-price-regular]").forEach((old) => { old.hidden = Boolean(said || many); });
  };
  const watch = form && price ? new MutationObserver(follow) : null;
  watch?.observe(form!, { childList: true, characterData: true, subtree: true });
  form?.addEventListener("change", follow);
  follow();
  let frame = 0;
  const update = () => {
    frame = 0;
    const orders = Array.from(document.querySelectorAll<HTMLElement>(".noor-s-order"))
      .filter((order) => order.querySelector(".noor-bar") && order.querySelector("form[data-order-form]"))
      .map((order) => ({ order, bounds: order.getBoundingClientRect() }));
    const next = orders.find(({ bounds }) => bounds.bottom > 0) ?? orders.at(-1);
    const atForm = next && next.bounds.top < window.innerHeight * 0.85 && next.bounds.bottom > 0;
    const atButton = Array.from(document.querySelectorAll<HTMLElement>("main [data-noor-order-link]:not([hidden])")).some((button) => {
      const { top, bottom } = button.getBoundingClientRect();
      return bottom > 0 && bottom < window.innerHeight - element.offsetHeight && top < bottom;
    });
    const hidden = !next || next.order !== target || Boolean(atForm) || atButton;
    element.toggleAttribute("data-hidden", hidden);
    element.inert = hidden;
    element.setAttribute("aria-hidden", String(hidden));
    element.setAttribute("data-ready", "");
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  update();
  return () => {
    watch?.disconnect();
    form?.removeEventListener("change", follow);
    window.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    if (frame) cancelAnimationFrame(frame);
  };
});
