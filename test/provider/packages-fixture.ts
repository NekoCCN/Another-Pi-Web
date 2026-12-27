import { requiredThemeRoles } from "../../native/web-pi-palette.mjs";

export function staticTheme(accent: string | number = "#0Af") {
  return JSON.stringify({
    name: "PRIVATE", $schema: "https://invalid.test/NEVER_FETCH",
    vars: { alias: "primary", primary: accent, private: "#123abc" },
    colors: { ...Object.fromEntries(requiredThemeRoles.map(key => [key, ""])), accent: "alias", selectedBg: 39 },
    export: { pageBg: "#345" },
  });
}
