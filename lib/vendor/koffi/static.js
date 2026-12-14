// SPDX-License-Identifier: MIT
// Vendored from Koffi (https://koffi.dev) — loads the prebuilt binary bundled in this folder.
// The prebuilt binaries are the official @koromix/koffi-win32-* 3.5.0 artifacts.

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const FILES = {
    'win32-x64': './koffi-win32-x64.node',
    'win32-arm64': './koffi-win32-arm64.node',
    'win32-ia32': './koffi-win32-ia32.node'
};

function loadStatic(pkg) {
    const file = FILES[pkg];
    if (!file)
        return null;
    return require(file);
}

export { loadStatic };
