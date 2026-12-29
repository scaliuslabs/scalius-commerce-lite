/**
 * The order form's option chips (one group per option of the product): a press picks the posted option that has the
 * chosen values. A value that does not go with the others chosen is struck through and still takes the press: the
 * nearest option that sells with it is chosen, so no press leads nowhere.
 */
export function enhanceOrderOptions(form: HTMLFormElement): void {
  const box = form.querySelector<HTMLElement>("[data-order-axes]");
  const list = form.querySelector<HTMLElement>("[data-order-options]");
  if (!box || !list) return;
  const options = [...list.querySelectorAll<HTMLInputElement>('input[name="cartItems"]')].map((input) => ({ input, values: JSON.parse(input.dataset.values ?? "[]") as string[] }));
  const chips = [...box.querySelectorAll<HTMLInputElement>("input[data-axis]")];
  const price = box.querySelector<HTMLElement>("[data-order-option-price]");
  const fits = (values: readonly string[], chosen: readonly string[], except = -1) => values.every((value, axis) => axis === except || value === chosen[axis]);

  const draw = () => {
    const chosen = options.find(({ input }) => input.checked) ?? options[0];
    if (!chosen) return;
    for (const chip of chips) {
      const axis = Number(chip.dataset.axis);
      chip.checked = chosen.values[axis] === chip.value;
      chip.closest("label")?.toggleAttribute("data-apart", !options.some(({ values }) => values[axis] === chip.value && fits(values, chosen.values, axis)));
    }
    if (price) price.textContent = chosen.input.dataset.price ?? "";
  };

  box.addEventListener("change", (event) => {
    const chip = event.target as HTMLInputElement;
    const axis = Number(chip.dataset.axis);
    const chosen = options.find(({ input }) => input.checked)?.values ?? [];
    const withValue = options.filter(({ values }) => values[axis] === chip.value);
    // The option nearest to what was chosen: the most values kept.
    const kept = (values: readonly string[]) => values.filter((value, index) => value === chosen[index]).length;
    const next = withValue.sort((left, right) => kept(right.values) - kept(left.values))[0];
    if (next) {
      next.input.checked = true;
      next.input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    draw();
  });
  // The chips stand for the list from here on (a browser that knows no `scripting` media query showed the list until now).
  form.dataset.optionsReady = "";
  window.addEventListener("pageshow", draw);
  draw();
}
