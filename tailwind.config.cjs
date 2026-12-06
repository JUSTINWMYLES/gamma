// Single source of truth lives in client/app — this root copy only exists so
// tooling invoked from the repo root (editor plugins, ad-hoc PostCSS runs)
// resolves the same theme instead of a stale default.
module.exports = require('./client/app/tailwind.config.cjs');
