/** The Workers runtime's HTMLRewriter, as the few calls a module makes of it (`Rewriter` names them); tests hand in their own. */
export function workersRewriter<Rewriter>(): Rewriter {
  const Native = (globalThis as { HTMLRewriter?: new () => Rewriter }).HTMLRewriter;
  if (!Native) throw new Error("HTMLRewriter is not available outside the Workers runtime.");
  return new Native();
}
