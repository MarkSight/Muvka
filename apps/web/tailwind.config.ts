import type { Config } from "tailwindcss";

export default {
  content: ["./src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        surface: "#101014",
        panel: "#18181f",
        edge: "#2a2a35",
        accent: "#7c6cf0",
      },
    },
  },
  plugins: [],
} satisfies Config;
