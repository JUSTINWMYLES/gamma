// client/app/svelte.config.js
//
// Shared by vite-plugin-svelte (build/dev) and svelte-check (CI type-check,
// CLI-12) so both preprocess <script lang="ts"> and <style> identically.
import sveltePreprocess from "svelte-preprocess";

export default {
  preprocess: sveltePreprocess(),
};
