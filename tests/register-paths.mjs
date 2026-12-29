import { existsSync } from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

const projectRoot = path.resolve(import.meta.dirname, "..")
const srcDir = path.join(projectRoot, "src")

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context)
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(srcDir, specifier.slice(2))
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, "index.ts"),
      ]
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          }
        }
      }
    }
    return nextResolve(specifier, context)
  },
})
