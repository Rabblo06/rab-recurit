// @ts-check
/**
 * The one Jest transform of rab-server and rab-worker: @swc/jest, transpile only.
 *
 * Before this, both packages ran ts-jest with `isolatedModules: true` (also transpile only). SWC emits the same CommonJS
 * the TypeScript compiler does for this code base, much faster. What it must keep, and the options that keep it:
 *   - legacy (experimental) decorators with reflected metadata (`design:type`, `design:paramtypes`): NestJS dependency
 *     injection and TypeORM column types depend on them (tsconfig.base.json: experimentalDecorators + emitDecoratorMetadata);
 *   - class fields with define semantics (TypeScript's default for target ES2022, which every tsconfig here uses);
 *   - class names (TypeORM and NestJS read `constructor.name`);
 *   - CommonJS output (Jest 29 runs these suites as CommonJS, exactly as ts-jest emitted them).
 * The target is ES2022, the tsconfig target the server and the Worker are built and run with (Node 24 runs it natively):
 * a higher target would test different emitted code from what production runs.
 * No type checking happens here, as before: `nx run <project>:lint` (tsc --noEmit over tsconfig.app.json AND
 * tsconfig.spec.json) is the type check, and CI runs it before the suites.
 * The proof that this changes nothing: src/__tests__/swc-transform-parity.spec.ts in rab-server.
 */
const swcOptions = {
  swcrc: false,
  jsc: {
    parser: { syntax: 'typescript', decorators: true, tsx: false, dynamicImport: true },
    // hidden.jest (hoists jest.mock above the imports) is what @swc/jest adds anyway; written out so the options shown
    // here are the options used.
    transform: { legacyDecorator: true, decoratorMetadata: true, useDefineForClassFields: true, hidden: { jest: true } },
    target: 'es2022',
    keepClassNames: true,
  },
  module: { type: 'commonjs' },
  sourceMaps: 'inline',
};

/**
 * A Jest transformer module (jest.config.ts: `transform: { '^.+\\.[tj]s$': '<rootDir>/../../tools/jest-swc-transform.cjs' }`).
 * Named by path rather than imported, so jest.config.ts stays free of require/import: Nx loads it as an ES module.
 * Every call gets its own copy of the options (@swc/jest writes its defaults into the object it is given).
 */
function createTransformer() {
  return require('@swc/jest').createTransformer(JSON.parse(JSON.stringify(swcOptions)));
}

module.exports = { createTransformer, swcOptions };
