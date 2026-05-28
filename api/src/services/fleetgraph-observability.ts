import { Client } from 'langsmith';

export function isLangSmithConfigured(): boolean {
  return Boolean(process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY);
}

export async function resolveFleetGraphTraceUrl(runId: string | null): Promise<string | null> {
  if (!runId || !isLangSmithConfigured()) return null;

  const client = new Client({
    apiKey: process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY,
    apiUrl: process.env.LANGSMITH_ENDPOINT || process.env.LANGCHAIN_ENDPOINT,
  });

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (process.env.FLEETGRAPH_SHARE_TRACES === 'true') {
        return await client.shareRun(runId);
      }
      return await client.getRunUrl({ runId });
    } catch (error) {
      lastError = error;
      if (attempt < 4) {
        await sleep(500 * (attempt + 1));
      }
    }
  }

  console.warn('[FleetGraph] Could not resolve LangSmith trace URL:', lastError);
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
