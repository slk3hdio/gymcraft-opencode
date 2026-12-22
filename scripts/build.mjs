import { build } from "esbuild"
import { mkdir, rm } from "node:fs/promises"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { dependencies, peerDependencies } = require("../package.json")
await rm("dist", { recursive: true, force: true })
await mkdir("dist", { recursive: true })
await build({
  entryPoints: { index: "src/index.ts", context: "src/context.ts" },
  platform: "node",
  target: "node22",
  bundle: true,
  format: "esm",
  splitting: true,
  chunkNames: "common",
  outdir: "dist",
  sourcemap: true,
  external: [...Object.keys(dependencies), ...Object.keys(peerDependencies)],
})
