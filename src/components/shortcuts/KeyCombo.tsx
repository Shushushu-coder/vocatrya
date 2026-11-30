"use client";

export function KeyCombo({
  keys,
  joiner = "+",
}: {
  keys: string[];
  // "+" renders a chord (Alt+←), "/" renders alternatives (← / →).
  joiner?: "+" | "/";
}) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {keys.map((key, index) => (
        <span key={`${key}-${index}`} className="flex items-center gap-1">
          {index > 0 && (
            <span className="text-xs text-muted-foreground">{joiner}</span>
          )}
          <kbd className="rounded border bg-muted px-1.5 py-0.5 font-sans text-[11px] font-medium">
            {key}
          </kbd>
        </span>
      ))}
    </span>
  );
}
