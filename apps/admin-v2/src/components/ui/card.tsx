import * as React from "react";

import { cn } from "@scalius/shared/utils";

/** Polaris card: white surface, 12px radius, bevel border and a soft shadow. */
const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div ref={ref} data-slot="card" className={cn("rounded-xl bg-card text-card-foreground shadow-card", className)} {...props} />
));
Card.displayName = "Card";

const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("flex flex-col gap-1 p-4", className)} {...props} />,
);
CardHeader.displayName = "CardHeader";

/** A heading: the card is a section of its page, and a screen reader's heading list names it. */
const CardTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, children, ...props }, ref) => <h2 ref={ref} className={cn("text-heading-sm", className)} {...props}>{children}</h2>,
);
CardTitle.displayName = "CardTitle";

const CardDescription = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("text-body text-muted-foreground", className)} {...props} />
  ),
);
CardDescription.displayName = "CardDescription";

/**
 * Shopify's card heading with an action: the title block on the left, the
 * action on the right. When the card is narrow (a phone, long Bangla copy)
 * the action drops under the heading instead of squeezing the description
 * into a thin column beside it. `heading` is the title block (a title and a
 * description, or a control that replaces them).
 */
function CardHeading({ heading, action, className }: { heading: React.ReactNode; action?: React.ReactNode; className?: string }) {
  return (
    <div className={cn("@container p-4", className)}>
      <div className="flex flex-col items-start gap-3 @md:flex-row @md:justify-between">
        <div className="min-w-0 self-stretch @md:flex-1">{heading}</div>
        {action ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 @md:shrink-0">{action}</div> : null}
      </div>
    </div>
  );
}

const CardRowsContext = React.createContext(false);

/** A card's own surface, or, inside `CardRows`, one of its rows. */
const CardFrame = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => {
  const row = React.useContext(CardRowsContext);
  return row
    ? <div ref={ref} data-slot="card-row" className={className} {...props} />
    : <Card ref={ref} className={className} {...props} />;
});
CardFrame.displayName = "CardFrame";

/** Short sections of one page in one card, a divided row each. */
function CardRows({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Card className={cn("min-w-0 [&>*+*]:border-t", className)}>
      <CardRowsContext.Provider value={true}>{children}</CardRowsContext.Provider>
    </Card>
  );
}

/**
 * A section whose head is one row: its title, a muted note beside it and its
 * action at the end. An empty section is that row alone, not a card with room
 * to spare; a body, when there is one, follows under it.
 */
function CardRow({ title, note, action, children, id, className }: {
  title: React.ReactNode;
  note?: React.ReactNode;
  action?: React.ReactNode;
  children?: React.ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <CardFrame id={id} className={className}>
      <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
        <div className="flex min-w-0 flex-1 basis-40 flex-wrap items-baseline gap-x-3">
          <CardTitle>{title}</CardTitle>
          {note ? <div className="min-w-0 break-words text-body text-muted-foreground">{note}</div> : null}
        </div>
        {action ? <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">{action}</div> : null}
      </div>
      {children ? <div className="px-4 pb-4">{children}</div> : null}
    </CardFrame>
  );
}

const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn("p-4 pt-0", className)} {...props} />,
);
CardContent.displayName = "CardContent";

const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("flex items-center gap-2 border-t p-4", className)} {...props} />
  ),
);
CardFooter.displayName = "CardFooter";

export { Card, CardFrame, CardRow, CardRows, CardHeader, CardHeading, CardFooter, CardTitle, CardDescription, CardContent };
