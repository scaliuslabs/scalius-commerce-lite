// What the checkout needs only in a store that sells beyond Bangladesh. Such a page draws CheckoutAbroad.astro before its
// own script: both download side by side, this part runs first, and the page finds it here. A store that sells to
// Bangladesh alone never loads it.
type Abroad = typeof import("./abroad");
let part: Abroad | null = null;

export const giveAbroad = (given: Abroad | null): void => { part = given; };
export const abroad = (): Abroad | null => part;
