// This folder is the app's root, whatever lockfiles sit above it.
const root = import.meta.dirname;
export default { turbopack: { root }, outputFileTracingRoot: root };
