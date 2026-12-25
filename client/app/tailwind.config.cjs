/**
 * Tailwind config — Gamma design system (2026 refresh).
 *
 * `brand` is the Gamma "iris" violet. `indigo` is aliased to the same scale so
 * the hundreds of existing `*-indigo-*` utilities across games and screens pick
 * up the refreshed brand hue without a mass rename. New code should prefer the
 * semantic `*-app-*` / component classes in src/global.css, or `brand-*`.
 */
const brand = {
  50: "#f3f0ff",
  100: "#e9e3ff",
  200: "#d5caff",
  300: "#b8a5ff",
  400: "#9a7dff",
  500: "#7c5cff",
  600: "#6a45f5",
  700: "#5934d9",
  800: "#482bb0",
  900: "#3a258a",
  950: "#221552",
};

module.exports = {
  // `hover:` utilities only apply on devices with a real hover pointer
  // (`@media (hover: hover) and (pointer: fine)`). On a phone a tap fires
  // :hover and it sticks until the next tap elsewhere, which leaves tapped
  // buttons looking highlighted. Hand-written :hover rules in global.css and
  // component styles use the same media query; touch feedback is `active:`.
  future: {
    hoverOnlyWhenSupported: true,
  },
  // `relative: true` resolves globs against THIS file, so the config behaves
  // the same whether Vite/PostCSS runs from client/app or the repo root.
  content: {
    relative: true,
    files: [
      './index.html',
      './src/**/*.{html,js,ts,svelte}',
      // CLI-20: instruction slides carry Tailwind classes (bgClass etc.).
      './src/**/*.instructions.json',
      '../shared/**/*.ts',
    ],
  },
  theme: {
    extend: {
      colors: {
        brand,
        indigo: brand,
      },
      fontFamily: {
        sans: [
          '"Plus Jakarta Sans Variable"',
          'system-ui',
          '-apple-system',
          '"Segoe UI"',
          'Roboto',
          '"Helvetica Neue"',
          'Arial',
          '"Apple Color Emoji"',
          '"Segoe UI Emoji"',
          '"Noto Color Emoji"',
          'sans-serif',
        ],
        display: ['"Bebas Neue"', '"Plus Jakarta Sans Variable"', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        glow: '0 10px 30px -10px var(--accent-glow-strong)',
      },
    },
  },
  plugins: [],
};
