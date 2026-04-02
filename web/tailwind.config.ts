import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
    './lib/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      // Catppuccin Mocha-inspired palette (matches the extension UI)
      colors: {
        base:     '#1e1e2e',
        mantle:   '#181825',
        crust:    '#11111b',
        surface0: '#313244',
        surface1: '#45475a',
        overlay0: '#6c7086',
        overlay1: '#7f849c',
        text:     '#cdd6f4',
        blue:     '#89b4fa',
        green:    '#a6e3a1',
        red:      '#f38ba8',
        peach:    '#fab387',
        yellow:   '#f9e2af',
        sky:      '#89dceb',
        mauve:    '#cba6f7',
      },
      borderColor: {
        DEFAULT: 'rgba(255,255,255,0.08)',
      },
    },
  },
  plugins: [],
};

export default config;
