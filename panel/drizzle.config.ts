import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: ['./src/db/schema.ts', './src/modules/marketing/schema.ts'],
  out: './src/db/migrations',
});
