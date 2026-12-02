// ESLint 10 flat config —— GGV 的「不退化防线」
//
// 设计取舍（2026-12-02 建立）：
//   本项目历史上没有 lint，代码里存在大量 `any` 与宽松类型（tsconfig strict: false）。
//   若一上来套 recommended 全家桶，会有数千条历史告警，谁都不会再看第二眼。
//   所以这里**只启用"能发现真实 bug"的规则**，风格类一律不管：
//     - 重复键 / 重复 case / 不可达代码 / 自赋值 / debugger  → 真 bug，必须拦
//     - 空代码块                                              → 警告（允许空 catch）
//   等历史问题逐步收敛后，再考虑加 eslint-plugin-vue 的 essential 规则集。
//
// 用法：npm run lint（只报不回写） / npm run lint:fix（自动修可修的）

import globals from 'globals'
import pluginVue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'

export default [
  {
    ignores: [
      'dist/**',
      'dist-electron/**',
      'node_modules/**',
      '.temp/**',
      'release/**',
      'tools/**/bin/**'
    ]
  },

  // TypeScript 基础 parser 配置（不含规则）
  tseslint.configs.base,

  // Vue 基础 parser 配置（不含规则）
  ...pluginVue.configs['flat/base'],

  {
    files: ['src/**/*.{js,ts,vue}', 'electron/**/*.js', 'vite.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node
      }
    },
    rules: {
      // —— 真 bug 拦截（error，会让 npm run lint 失败）——
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-self-assign': 'error',
      'no-obj-calls': 'error',
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-unsafe-negation': 'error',

      // —— 警告（不阻塞，但会被看到）——
      'no-constant-condition': ['warn', { checkLoops: false }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-prototype-builtins': 'warn',
      'no-useless-escape': 'warn',

      // —— 项目现状决定，暂不启用 ——
      // strict: false + 大量 any；开启后会淹没真问题，等单独收敛
      'no-unused-vars': 'off',
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/ban-ts-comment': 'off'
    }
  },

  // .vue 文件：<script> 走 TS parser
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser
      }
    }
  }
]
