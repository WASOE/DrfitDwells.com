export async function resolve(specifier, context, nextResolve) {
  if (specifier === './atomic-production.mjs' &&
      context.parentURL?.endsWith('/scripts/release-safety/coordinated-rollback.mjs')) {
    return { url: new URL('./atomic-shim.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
