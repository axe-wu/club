import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/bin.ts"],
    outDir: "dist",
    sourcemap: true,
    clean: true,
    copy: [{ from: "../web/public/avatars/v1", to: "dist/avatars" }],
    deps: {
      alwaysBundle: (id: string) => id.startsWith("@t3tools/"),
      onlyBundle: false,
    },
  },
});
