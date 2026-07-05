/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // MyCosmos brand system (Doc §03 配色系统). The `cosmos-*` tokens keep their
        // original names so every component reads through the same semantic slots —
        // only the values changed: light minimalism → deep-space dark.
        cosmos: {
          bg: "#07080F", // Deep Space — canvas / app shell
          panel: "#13162B", // Nebula Indigo — panels, cards, popups
          surface: "#1B1F3B", // raised surface (hover / active rows, inputs)
          ink: "#F2F0FF", // Starlight — primary text on dark
          muted: "#8E8BC4", // dimmed lilac-grey for secondary text
          line: "#2A2E4E", // hairline borders on nebula
          accent: "#7C5CFF", // Cosmic Violet — primary action
          lilac: "#A58CFF", // Aurora Lilac — secondary accent / think
          cyan: "#5FD0FF", // Ion Cyan — highlight / active node
          idle: "#565A7E",
          think: "#A58CFF",
          run: "#38D39F",
          wait: "#F2A93B",
          error: "#FF5C6C",
        },
        // Raw brand palette, for gradients / logo / decorative use.
        brand: {
          void: "#07080F",
          nebula: "#13162B",
          violet: "#7C5CFF",
          lilac: "#A58CFF",
          cyan: "#5FD0FF",
          star: "#F2F0FF",
        },
      },
      fontFamily: {
        // Body: native, refined, legible at small sizes (this is a dense desktop tool).
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "SF Pro Text",
          "system-ui",
          "Segoe UI",
          "sans-serif",
        ],
        // Display: geometric, characterful — wordmark, headers, numerals.
        display: ["Sora", "-apple-system", "system-ui", "sans-serif"],
      },
      boxShadow: {
        // Dark-theme depth: shadows lean on deep space + a whisper of violet.
        panel: "0 10px 40px -8px rgba(3,4,12,0.7), 0 0 0 1px rgba(124,92,255,0.05)",
        popup: "0 18px 60px -12px rgba(3,4,12,0.85), 0 0 0 1px rgba(124,92,255,0.08)",
        glow: "0 0 24px -2px rgba(124,92,255,0.55)",
        "glow-cyan": "0 0 22px -2px rgba(95,208,255,0.5)",
      },
      keyframes: {
        twinkle: {
          "0%, 100%": { opacity: "0.35" },
          "50%": { opacity: "1" },
        },
      },
      animation: {
        twinkle: "twinkle 4s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};
