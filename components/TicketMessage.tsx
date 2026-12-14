import type { ReactNode } from "react";

export function TicketMessage({
  heading,
  children,
}: {
  heading: string;
  children: ReactNode;
}) {
  return (
    <main className="page-frame surface px-5 sm:px-9 py-8 text-center">
      <h1 className="file-heading">{heading}</h1>
      {children}
    </main>
  );
}
