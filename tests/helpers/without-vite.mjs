// Vite gathers the stylesheets and fonts that the app's modules import. Node can't,
// so a test that only needs the code around them imports this first.
import { registerHooks } from 'node:module'

registerHooks({ load: (url, context, next) => /\.css(\?|$)|\/bundledKatexCss\.ts/.test(url)
  ? { format: 'module', source: "export const bundledKatex = '';", shortCircuit: true } : next(url, context) })
