import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'esm',
  dts: true,
  clean: true,
  copy: ['plugins/src/video/bilibili.py'],
  deps: {
    neverBundle: ['@larksuiteoapi/node-sdk', '@google/genai', 'tdl', 'prebuilt-tdlib', 'markdown-it', 'markdown-it-math-loose'],
  },
});
