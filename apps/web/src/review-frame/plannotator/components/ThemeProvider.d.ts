import type { FC, ReactNode } from "react";
export declare const ThemeProvider: FC<{
  children: ReactNode;
  defaultTheme?: "dark" | "light" | "system";
  storageKey?: string;
}>;
