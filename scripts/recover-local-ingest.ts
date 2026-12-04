/** Direct source-only recovery. Running this requires separate execution approval. */
import dotenv from 'dotenv';
import { resolve } from 'node:path';

process.chdir(resolve(__dirname, '..'));
dotenv.config({ path: '.env.local', quiet: true });
// Only this process is changed. No stored credentials or shared settings change.
process.env.USE_LOCAL_DB = 'true';
process.env.OPENAI_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';
process.env.ADS_API_TOKEN = '';

async function main() {
  if (process.argv.length > 2) throw new Error('Recovery accepts no overrides');
  const { runLocalIngest } = await import('../src/lib/sync/local-ingest');
  const { resetDbClient } = await import('../src/lib/db/driver');
  try {
    const result = await runLocalIngest();
    console.log(`Local source recovery: ${result.success ? 'complete' : 'not complete'}`);
    if (!result.success) process.exitCode = 1;
  } finally {
    await resetDbClient();
  }
}

main().catch(() => {
  console.error('Local source recovery failed; inspect the local poll status');
  process.exitCode = 1;
});
