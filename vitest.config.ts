import { defineConfig } from 'vitest/config';

// Tests that open terminal windows or talk to real processes must skip themselves
// unless the environment variable HAT_LIVE is "1".
export default defineConfig({
	test: {
		include: ['packages/*/{src,test}/**/*.test.ts', 'plugin/{src,test}/**/*.test.ts'],
		exclude: ['**/node_modules/**', '**/dist/**', '**/.tmp/**'],
		testTimeout: 15_000,
	},
});
