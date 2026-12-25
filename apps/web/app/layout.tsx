import type { ReactNode } from "react";
import { readThemePreference } from "../src/theme-preference";
import "./globals.css";

export const metadata = { title: "FounderOS" };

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
