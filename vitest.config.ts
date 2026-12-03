import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 端到端用例要拉起真实的 tsx 子进程 + 多个 git 操作，5s 默认值不够
    testTimeout: 120_000,
    hookTimeout: 60_000,
    server: {
      deps: {
        inline: ['vitest-package-exports'],
      },
    },
  },
})
