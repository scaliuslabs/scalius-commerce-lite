import type { LayoutCategory } from "./LayoutField";

interface TreeCategory {
  id: string;
  name: string;
  parentId?: string | null;
  productLayout?: string | null;
}

/** A category and those above it, the nearest first, with the layout each gives its products. */
export function layoutCategories(id: string | null | undefined, categories: readonly TreeCategory[]): LayoutCategory[] {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const chain: LayoutCategory[] = [];
  // At most four levels; a broken parent never loops.
  for (let at = id ? byId.get(id) : undefined; at && chain.length < 4; at = at.parentId ? byId.get(at.parentId) : undefined) {
    chain.push({ name: at.name, layout: at.productLayout ?? null });
  }
  return chain;
}
