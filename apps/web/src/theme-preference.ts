import { localWebConfig } from "@founderos/security";
import { cookies } from "next/headers";

export async function readThemePreference() {
  const name = `founderos_theme_${localWebConfig().port}`;
  const value = (await cookies()).get(name)?.value;
  return {
    name,
    value: value === "light" || value === "system" ? value : "dark",
  } as const;
}

export type ThemePreference = Awaited<ReturnType<typeof readThemePreference>>;
