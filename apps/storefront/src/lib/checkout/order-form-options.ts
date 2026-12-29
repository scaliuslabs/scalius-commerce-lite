/**
 * The order form's option chips (one group per option of the product): the
 * values chosen pick the posted option, and until every question is answered
 * none is posted. A value that does not go with the others chosen is struck
 * through and still takes the press: what does not go with it is asked again.
 */
export function enhanceOrderOptions(form: HTMLFormElement): void {
  const box = form.querySelector<HTMLElement>("[data-order-axes]");
  const list = form.querySelector<HTMLElement>("[data-order-options]");
  if (!box || !list) return;
  const options = [...list.querySelectorAll<HTMLInputElement>('input[name="cartItems"]')]
    .map((input) => ({ input, values: JSON.parse(input.dataset.values ?? "[]") as string[], amount: Number(input.dataset.amount ?? 0) }));
  const chips = [...box.querySelectorAll<HTMLInputElement>("input[data-axis]")];
  const price = box.querySelector<HTMLElement>("[data-order-option-price]");
  const axes = new Set(chips.map((chip) => Number(chip.dataset.axis))).size;
  /** The options that have these values; an open question is no hindrance. */
  const fitting = (chosen: readonly string[]) => options.filter(({ values }) => chosen.every((value, axis) => !value || values[axis] === value));
  const read = () => Array.from({ length: axes }, (_, axis) => chips.find((chip) => Number(chip.dataset.axis) === axis && chip.checked)?.value ?? "");

  const draw = (chosen = read()) => {
    for (const chip of chips) {
      const axis = Number(chip.dataset.axis);
      chip.checked = chosen[axis] === chip.value;
      chip.closest("label")?.toggleAttribute("data-apart", fitting(chosen.with(axis, chip.value)).length === 0);
    }
    const left = fitting(chosen);
    const exact = chosen.every(Boolean) ? left[0]?.input : undefined;
    for (const { input } of options) input.checked = input === exact;
    if (price) {
      const byPrice = left.toSorted((a, b) => a.amount - b.amount);
      price.textContent = [...new Set([byPrice[0], byPrice.at(-1)].map((option) => option?.input.dataset.price ?? ""))].join(" – ");
    }
  };

  box.addEventListener("change", (event) => {
    const pressed = Number((event.target as HTMLInputElement).dataset.axis);
    let chosen = read();
    // From the last question back, until something sells with the value pressed.
    for (let axis = axes - 1; axis >= 0 && fitting(chosen).length === 0; axis -= 1) if (axis !== pressed) chosen = chosen.with(axis, "");
    draw(chosen);
    list.dispatchEvent(new Event("change", { bubbles: true }));
  });
  // The chips stand for the list from here on (a browser that knows no `scripting` media query showed the list until now).
  form.dataset.optionsReady = "";
  window.addEventListener("pageshow", () => draw());
  draw();
}
