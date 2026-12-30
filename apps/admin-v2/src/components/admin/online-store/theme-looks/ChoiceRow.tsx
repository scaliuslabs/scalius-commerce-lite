/** One setting of the customiser: its name, and its choices as pictures one presses. */
import type { ReactNode } from "react";
import { cn } from "@scalius/shared/utils";

const COLUMNS = { 2: "grid-cols-2", 3: "grid-cols-3", 4: "grid-cols-4", 5: "grid-cols-5" } as const;

export interface Choice { value: string; label: string; picture: ReactNode }

export function ChoiceRow({ title, help, choices, value, onChoose, across = 3, quiet = false }: { title: string; help?: string; choices: readonly Choice[]; value: string; onChoose: (value: string) => void; across?: keyof typeof COLUMNS; /** The picture says it all (a colour, a letter): the name is only spoken. */ quiet?: boolean }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-body font-medium">{title}</legend>
      <div className={cn("grid", quiet ? "gap-1.5" : "gap-2", COLUMNS[across])}>
        {choices.map((choice) => (
          <button key={choice.value} type="button" aria-pressed={choice.value === value} aria-label={quiet ? choice.label : undefined} title={quiet ? choice.label : undefined} onClick={() => onChoose(choice.value)} className={cn("flex flex-col gap-1 rounded-lg text-center text-body text-muted-foreground hover:bg-accent aria-pressed:text-foreground", !quiet && "p-1")}>
            <span className={cn("block w-full overflow-hidden rounded-md border", choice.value === value ? "border-foreground ring-1 ring-foreground" : "border-border")}>{choice.picture}</span>
            {!quiet && <span className="line-clamp-2">{choice.label}</span>}
          </button>
        ))}
      </div>
      {help && <p className="text-body text-muted-foreground">{help}</p>}
    </fieldset>
  );
}
