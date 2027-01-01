import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * NodeNext source uses `.js` specifiers for TypeScript files. Vitest loads the
 * `.ts` sources directly, so map relative `.js` imports to sibling `.ts` files
 * when the compiled file does not exist.
 */
function tsSourceResolution() {
  return {
    name: 'dsh-zen-ts-source-resolution',
    enforce: 'pre' as const,
    resolveId(source: string, importer: string | undefined) {
      if (!importer || !source.startsWith('.') || !source.endsWith('.js')) return null
      const cleanImporter = importer.startsWith('file://')
        ? fileURLToPath(importer.split('?')[0]!)
        : importer.split('?')[0]!
      const candidate = resolve(dirname(cleanImporter), source).replace(/\.js$/, '.ts')
      return existsSync(candidate) ? candidate : null
    },
  }
}

export default defineConfig({
  plugins: [tsSourceResolution()],
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
