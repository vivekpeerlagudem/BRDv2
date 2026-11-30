import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'server',
    include: ['src/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Tests never call a real AI API, whatever .env.local says (the config loader does not override a variable that
    // is already set, so this wins over AI_PROVIDER=openai in .env.local).
    env: { AI_PROVIDER: 'fake' },
  },
});
