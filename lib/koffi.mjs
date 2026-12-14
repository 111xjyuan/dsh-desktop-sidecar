// Vendored Koffi 3.5.0 (MIT) with prebuilt Windows binaries.
//
// The plugin used to depend on the `koffi` npm package, whose install script is
// blocked by pnpm 11 until the user explicitly approves it — which made fresh
// installs fail with ERR_PNPM_IGNORED_BUILDS. Shipping the loader and prebuilt
// binaries in the tarball removes every install script: installing this plugin
// runs nothing and works out of the box.
//
// Loader: lib/vendor/koffi/index.js (copied from koffi/src/koffi/index.js,
// only the static-loader import path changed).
// Binaries: official @koromix/koffi-win32-{x64,arm64,ia32} 3.5.0.

export { default } from './vendor/koffi/index.js';
