import type { Metadata } from "next";
import type { ReactNode } from "react";
import { readThemePreference } from "../src/theme-preference";
import "./globals.css";

/** Each page names itself as in its breadcrumb, never by its content. */
export const metadata: Metadata = {
  title: { default: "FounderOS", template: "%s · FounderOS" },
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const theme = await readThemePreference();
  return (
    <html lang="en" data-theme={theme.value}>
      <body>{children}</body>
    </html>
  );
}
