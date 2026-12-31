/** An outline's lines as SVG markup: constants of ours (the icon list), never a merchant's text. */
export const iconLines = (nodes: ReadonlyArray<readonly [tag: string, attributes: Readonly<Record<string, string>>]>): string =>
  nodes.map(([tag, attributes]) => `<${tag} ${Object.entries(attributes).map(([key, value]) => `${key}="${value}"`).join(" ")}></${tag}>`).join("");
