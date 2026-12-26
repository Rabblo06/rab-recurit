export default {
  displayName: 'rab-front',
  preset: '../../jest.preset.js',
  // jsdom >= 31 (parse5 >= 8.1.1) through Jest's abstract jsdom environment; see the file's header.
  testEnvironment: '<rootDir>/src/jest-jsdom-environment.ts',
  transform: {
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  transformIgnorePatterns: ['node_modules/(?!(?:@blobatar/react|blobatar)/)'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'html'],
  setupFilesAfterEnv: ['<rootDir>/src/setup-tests.ts'],
  coverageDirectory: '../../coverage/packages/rab-front',
};
