// Stand-in for "*.module.css" in scripts that render pages outside Next.js (no bundler to load CSS):
// every class name is just its own key, e.g. styles.tile === "tile".
module.exports = new Proxy({}, { get: (_, k) => (k === "__esModule" ? false : String(k)) });
