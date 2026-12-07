/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  // Runs before any test module is loaded: forces a test environment and an
  // unreachable DATABASE_URL so no test can reach the shared Atlas database.
  setupFiles: ['<rootDir>/tests/setup-env.ts'],
  setupFilesAfterEnv: ['<rootDir>/tests/setup-after-env.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  // tsconfig baseUrl is ./src, and some imports use it directly ('app/...').
  modulePaths: ['<rootDir>/src'],
  moduleNameMapper: {
    '^@app/(.*)$': '<rootDir>/src/app/$1',
    '^@prisma/(.*)$': '<rootDir>/src/generated/prisma/$1',
  },
  clearMocks: true,
};
