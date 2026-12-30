/**
 * The pictures of the choices that are not a layout: a look by its photo,
 * colours as a strip, letters in their own face, a button and a corner in the
 * shop's own colours. Only what the choice changes differs from one to the next.
 */
export const LookSample = ({ src }: { src: string }) => <img src={src} alt="" width="160" height="120" loading="lazy" className="aspect-[4/3] w-full object-cover object-top" />;

/** Page, soft ground, ink, button. */
export const ColourSample = ({ colours }: { colours: readonly string[] }) => (
  <span className="grid h-9 grid-flow-col">{colours.map((colour, at) => <span key={at} style={{ background: colour }} />)}</span>
);

export const LetterSample = ({ family, weight, capitals = false }: { family: string; weight: number; capitals?: boolean }) => (
  <span className="grid h-9 place-items-center bg-card text-foreground" style={{ fontFamily: family, fontWeight: weight }}><span className="text-heading-lg">{capitals ? "AG" : "Ag"} অ</span></span>
);

export const ButtonSample = ({ radius, words, colour, ink }: { radius: string; words: string; colour: string; ink: string }) => (
  <span className="grid h-12 place-items-center bg-card px-2"><span className="grid h-8 w-full place-items-center text-body font-medium" style={{ background: colour, color: ink, borderRadius: radius }}>{words}</span></span>
);

export const CornerSample = ({ radius, colour }: { radius: string; colour: string }) => (
  <span className="grid h-16 place-items-center bg-card"><span className="h-11 w-10 border" style={{ borderRadius: radius, background: colour }} /></span>
);
