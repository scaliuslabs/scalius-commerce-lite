import { ChoiceField } from "~/components/ui/field";
import { Switch } from "~/components/ui/switch";

/** A switch with its label after it and its help underneath (F2), the switch on the first line. */
export function SwitchField({ id, label, help, checked, onCheckedChange }: {
  id: string;
  label: string;
  help?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <ChoiceField
      id={id}
      label={label}
      help={help}
      control={<Switch id={id} checked={checked} aria-describedby={help ? `${id}-help` : undefined} onCheckedChange={onCheckedChange} />}
    />
  );
}
