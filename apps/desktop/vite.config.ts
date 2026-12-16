/** 直接解析工作区源码，首次测试和独立启动都不依赖其他包的旧产物。 */
import {defineConfig} from 'vite';

export default defineConfig({
  base: './',
  resolve: {tsconfigPaths: true},
  build: {outDir: 'dist/renderer'},
});
