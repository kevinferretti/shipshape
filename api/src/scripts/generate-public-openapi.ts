import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generatePublicOpenApiDocument,
} from '../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../platform/openapi/publicRegistry.js';
import '../routes/v1/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '../../..');
const outputPath = resolve(repoRoot, 'docs/openapi.json');

const document = generatePublicOpenApiDocument(publicRouteRegistry.list());

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

console.log(`Public OpenAPI spec written to ${outputPath}`);

process.exit(0);
