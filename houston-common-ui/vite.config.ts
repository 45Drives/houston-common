import path, { dirname } from "path";
import { fileURLToPath } from "url";
const __dirname = dirname(fileURLToPath(import.meta.url));

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import VueDevTools from 'vite-plugin-vue-devtools'


import dts from 'vite-plugin-dts'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    VueDevTools(),
    dts({
      tsconfigPath: './tsconfig.app.json',
      rollupTypes: true,
      entryRoot: 'lib'
    })
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './lib')
    }
  },
  build: {
    minify: false,
    lib: {
      entry: path.resolve(__dirname, 'lib/index.ts'),
      name: 'Houston Common UI',
      fileName: 'index',
      formats: ['es', 'cjs'],
    },
    target: ["chrome87", "edge88", "firefox78", "safari14"],
    sourcemap: true,
    rollupOptions: {
      // externalize deps that shouldn't be bundled
      // into the library
      external: ['vue', /^@45drives/],
      onwarn(warning, warn) {
        const file = warning.id ?? warning.loc?.file ?? '';
        if (warning.code === 'INVALID_ANNOTATION' && /(?:^|[\\/])node_modules[\\/]/.test(file)) {
          return;
        }
        warn(warning);
      },
      output: {
        // Provide global variables to use in the UMD build
        // for externalized deps
        globals: {
          vue: 'Vue',
        }
      }
    }
  },
  assetsInclude: [
    "**/*.glb"
  ]
})
