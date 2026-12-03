import { defaultConfig } from "@tamagui/config/v6";
import { defineConfig } from "vite";

// The app uses the light theme, the Button's level2 theme, and pointer media queries.
const { light, light_level2 } = defaultConfig.themes;
const { hoverable, touchable } = defaultConfig.media;
const config = {
  ...defaultConfig,
  themes: { light, light_level2 },
  media: { hoverable, touchable },
  settings: {
    ...defaultConfig.settings,
    mediaQueryDefaultActive: { hoverable: true, touchable: false },
  },
};

export default defineConfig({
  base: "./",
  resolve: {
    alias: [
      { find: /^react-native$/, replacement: "react-native-web" },
      { find: /^react-dom\/client$/, replacement: "preact/compat/client" },
      { find: /^react-dom$/, replacement: "preact/compat" },
      { find: /^react$/, replacement: "preact/compat" },
      { find: /^react\/jsx-runtime$/, replacement: "preact/jsx-runtime" },
    ],
  },
  define: {
    __ANDROID_TAMAGUI_CONFIG__: JSON.stringify(config),
    // The bundled WebView UI generates its styles at runtime in production.
    "process.env.TAMAGUI_RUNTIME": "undefined",
    "process.env.TAMAGUI_DID_OUTPUT_CSS": "undefined",
    "process.env.TAMAGUI_DOES_SSR_CSS": "undefined",
    "process.env.DEBUG": "undefined",
    "process.env.IS_STATIC": "undefined",
    "process.env.TAMAGUI_ENABLE_STYLE_TOKEN_PROVENANCE": "undefined",
    "process.env.TAMAGUI_DISABLE_NO_THEME_WARNING": "undefined",
    "process.env.TAMAGUI_ENVIRONMENT": "undefined",
    "process.env.TAMAGUI_CSS_LAYER": "undefined",
    "process.env.TAMAGUI_BAIL_AFTER_SCANNING_X_CSS_RULES": "undefined",
    "process.env.TAMAGUI_HEADLESS": "undefined",
    "process.env.TAMAGUI_CSS_VARIABLE_PREFIX": "undefined",
    "process.env.TAMAGUI_TOKEN_PREFIX": "undefined",
    "process.env": JSON.stringify({ NODE_ENV: "production", TAMAGUI_TARGET: "web" }),
  },
  build: {
    target: "chrome87",
    modulePreload: { polyfill: false },
    minify: "terser",
    terserOptions: { compress: { passes: 3 } },
  },
});
