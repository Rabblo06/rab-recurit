// eslint-disable-next-line @typescript-eslint/no-require-imports
const { swcJestTransform } = require('../../tools/jest-swc-transform.cjs');

export default {
  displayName: 'rab-server',
  preset: '../../jest.preset.js',
  transform: {
    // @swc/jest, transpile only (tools/jest-swc-transform.cjs explains every option). Until 2026-12 this was ts-jest with
    // `isolatedModules: true` (CI audit 2026-11-12, S3), also transpile only: type-safety is `rab-server:lint`'s job, `tsc
    // --noEmit` over BOTH tsconfig.app.json and tsconfig.spec.json (project.json), which ci-server runs before the suites.
    // SWC keeps legacy decorators and their reflected metadata (design:type, design:paramtypes), which NestJS dependency
    // injection and TypeORM read; src/__tests__/swc-transform-parity.spec.ts proves it on real classes of this package.
    '^.+\\.[tj]s$': swcJestTransform(),
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  // Fails the whole run before any fixture is written unless TEST_DATABASE_URL / TEST_DATABASE_ADMIN_URL (or its deprecated
  // name TEST_DATABASE_URL_UNPOOLED) are set and agree
  // (see src/jest-global-setup.ts and src/database/typeorm/core/test-database-guard.ts).
  globalSetup: '<rootDir>/src/jest-global-setup.ts',
  setupFiles: ['<rootDir>/src/jest-setup.ts'],
  setupFilesAfterEnv: ['<rootDir>/src/jest-probe.ts'],
  // Part C1 (C1b): node, plus dropping the workspace schemas a test file's fixtures created once the file is done, so one
  // shared in-band database does not accumulate hundreds of schemas (CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS=true keeps them).
  testEnvironment: '<rootDir>/src/__tests__/integration/helpers/fixture-schema-cleanup-environment.ts',
  // Default node_modules exclusion doesn't match workspace packages resolved
  // through a symlink (@rab/shared, @rab/ui) — their real path is outside
  // node_modules, so the transform would otherwise try to "compile" their already-built
  // dist-cjs/dist-esm output.
  transformIgnorePatterns: ['/node_modules/', '/dist-cjs/', '/dist-esm/'],
  // Opt-in load tests (RAB_LOAD_TEST=1, see src/__tests__/load) never run in the default suite.
  testPathIgnorePatterns: ['/node_modules/', '/__tests__/load/'],
  // CI audit 2026-12-09 (A): `--shard=i/n` splits by the saved per-file durations in jest-shard-timings.json (refresh:
  // tools/jest-shard-timings.cjs), not by path hash; files with no saved duration fall back to path order. Same order
  // within a shard as before. Without --shard this changes nothing.
  testSequencer: '<rootDir>/../../tools/jest-duration-sequencer.cjs',
  coverageDirectory: '../../coverage/packages/rab-server',
};
