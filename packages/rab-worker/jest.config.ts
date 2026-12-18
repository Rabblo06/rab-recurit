// eslint-disable-next-line @typescript-eslint/no-require-imports
const { swcJestTransform } = require('../../tools/jest-swc-transform.cjs');

export default {
  displayName: 'rab-worker',
  preset: '../../jest.preset.js',
  transform: {
    // @swc/jest, transpile only, the same transform as rab-server's (tools/jest-swc-transform.cjs explains every option).
    // Until 2026-12 this was ts-jest with `isolatedModules: true`, also transpile only. Type-safety is `rab-worker:lint`'s
    // job: plain `tsc --noEmit` over BOTH tsconfig.app.json and tsconfig.spec.json (the app config excludes *.spec.ts, so
    // without the second pass a type error in a spec, e.g. reading a column the query never selected, was never reported
    // by anything). That split, "test = jest, types = tsc", is the one this monorepo's other packages already use (see
    // rab-server's own README entry for `yarn lint` vs `yarn test`).
    '^.+\\.[tj]s$': swcJestTransform(),
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  // @react-pdf/renderer is ESM-only; Jest 29's module runtime cannot load it. The mapping hands specs the same package
  // loaded through Node's own require(esm), exactly as the compiled Worker loads it (see the helper's header).
  moduleNameMapper: { '^@react-pdf/renderer$': '<rootDir>/src/__tests__/helpers/react-pdf-node-loader.ts' },
  // Fails the run before any fixture is written unless the TEST_* pair is valid and agrees (live identity proof included).
  globalSetup: '<rootDir>/src/jest-global-setup.ts',
  setupFiles: ['<rootDir>/src/jest-setup.ts'],
  // Part C1 (C1b): node, plus dropping the workspace schemas a test file's fixtures created once the file is done (same as
  // rab-server's jest.config.ts; CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS=true keeps them).
  testEnvironment: '<rootDir>/src/__tests__/integration/helpers/fixture-schema-cleanup-environment.ts',
  // Same reasoning as rab-server's own jest.config.ts: @rab/shared/@rab/ui
  // resolve through a workspace symlink outside node_modules, so the transform
  // must not try to re-"compile" their already-built dist output; @rab/server
  // is the same case for this package specifically (its compiled dist/*.js
  // + dist/*.d.ts is what this package's imports actually resolve to).
  transformIgnorePatterns: ['/node_modules/', '/dist-cjs/', '/dist-esm/', '/rab-server/dist/'],
  // Opt-in load tests (RAB_LOAD_TEST=1, see src/__tests__/load) never run in the default suite — same convention as rab-server's own jest.config.ts.
  // The PDF renderer-migration harness (src/__tests__/pdf-equality) has its own database-free config: `test-pdf-equality`.
  testPathIgnorePatterns: ['/node_modules/', '/__tests__/load/', '/__tests__/pdf-equality/'],
  coverageDirectory: '../../coverage/packages/rab-worker',
};
