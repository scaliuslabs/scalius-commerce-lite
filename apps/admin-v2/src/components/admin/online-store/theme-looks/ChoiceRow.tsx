/** One setting of the Design tab: its name, and its choices as pictures. Arrow keys move between them. */
import { useId, type ReactNode } from "react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { cn } from "@scalius/shared/utils";

export interface Choice { value: string; label: string; picture: ReactNode }
const COLUMNS = { 2: "grid-cols-2", 3: "grid-cols-3", 4: "grid-cols-4", 5: "grid-cols-5" } as const;

export function ChoiceRow({ id, title, note, help, action, choices, value, onChoose, across = 3, quiet = false }: {
  /** The setting's name, for a click in the preview and for tests. */
  id: string;
  title: string;
  /** Beside the title, quietly: where it counts. */
  note?: string | undefined;
  help?: string | undefined;
  /** Beside the title: more choices, or the shop's own. */
  action?: ReactNode;
  choices: readonly Choice[];
  /** Null when no choice is the theme's (colours of its own). */
  value: string | null;
  onChoose: (value: string) => void;
  across?: keyof typeof COLUMNS;
  /** The picture says it all (a colour, a letter): the choice's name is only spoken. */
  quiet?: boolean;
}) {
  const label = useId();
  return (
    <div data-design-setting={id} className="flex flex-col gap-2">
      <div className="flex min-h-6 items-center justify-between gap-2"><p id={label} className="text-body font-medium">{title}{note ? <span className="font-normal text-muted-foreground"> {note}</span> : null}</p>{action}</div>
      <RadioGroupPrimitive.Root aria-labelledby={label} aria-describedby={help ? `${label}-help` : undefined} value={value ?? ""} onValueChange={onChoose} className={cn("grid", quiet ? "gap-1.5" : "gap-2", COLUMNS[across])}>
        {choices.map((choice) => (
          <RadioGroupPrimitive.Item
            key={choice.value}
            value={choice.value}
            aria-label={quiet ? choice.label : undefined}
            title={quiet ? choice.label : undefined}
            className={cn(
              "group flex min-w-0 flex-col gap-1 rounded-lg text-center text-body text-muted-foreground outline-none hover:bg-accent data-[state=checked]:text-foreground",
              !quiet && "p-1",
            )}
          >
            <span className="block w-full overflow-hidden rounded-md border border-border group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-1 group-focus-visible:ring-offset-card group-data-[state=checked]:border-foreground group-data-[state=checked]:ring-1 group-data-[state=checked]:ring-foreground">
              {choice.picture}
            </span>
            {quiet ? null : <span className="wrap-break-word">{choice.label}</span>}
          </RadioGroupPrimitive.Item>
        ))}
      </RadioGroupPrimitive.Root>
      {help ? <p id={`${label}-help`} className="text-body text-muted-foreground">{help}</p> : null}
    </div>
  );
}
