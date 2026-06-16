import type { Config } from "tailwindcss";

export default {
  content: ["./src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-ui)"],
        content: ["var(--font-content)"],
        mono: ["var(--font-mono)"],
      },
      colors: {
        surface: "rgb(var(--color-surface) / <alpha-value>)",
        panel: "rgb(var(--color-panel) / <alpha-value>)",
        edge: "rgb(var(--color-edge) / <alpha-value>)",
        accent: "rgb(var(--color-accent) / <alpha-value>)",
        // The text scale (100–600) and the background scale (700–950) are
        // both remapped to theme variables so every text-zinc-*/bg-zinc-*
        // utility already in use adapts to light/dark automatically.
        white: "rgb(var(--color-white) / <alpha-value>)",
        zinc: {
          100: "rgb(var(--color-zinc-100) / <alpha-value>)",
          200: "rgb(var(--color-zinc-200) / <alpha-value>)",
          300: "rgb(var(--color-zinc-300) / <alpha-value>)",
          400: "rgb(var(--color-zinc-400) / <alpha-value>)",
          500: "rgb(var(--color-zinc-500) / <alpha-value>)",
          600: "rgb(var(--color-zinc-600) / <alpha-value>)",
          700: "rgb(var(--color-zinc-700) / <alpha-value>)",
          800: "rgb(var(--color-zinc-800) / <alpha-value>)",
          900: "rgb(var(--color-zinc-900) / <alpha-value>)",
          950: "rgb(var(--color-zinc-950) / <alpha-value>)",
        },
      },
    },
  },
  plugins: [],
} satisfies Config;
