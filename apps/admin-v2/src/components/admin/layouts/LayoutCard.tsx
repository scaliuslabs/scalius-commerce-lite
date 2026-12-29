import type { ComponentProps, ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { useMessages } from "~/i18n";
import { layoutMessages } from "~/i18n/layouts";
import { LayoutField } from "./LayoutField";

/** A record's own layout, in the side column of its editor; `children` are more choices of the same card. */
export function LayoutCard({ children, ...field }: ComponentProps<typeof LayoutField> & { children?: ReactNode }) {
  const t = useMessages(layoutMessages);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("layout")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <LayoutField {...field} label={field.label ?? t("ownPage")} />
        {children}
      </CardContent>
    </Card>
  );
}
