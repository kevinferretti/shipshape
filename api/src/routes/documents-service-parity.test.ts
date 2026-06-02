import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentFilePath = fileURLToPath(import.meta.url);
const routesDir = path.dirname(currentFilePath);
const documentsRoutePath = path.join(routesDir, 'documents.ts');

describe('Documents route service parity', () => {
  it('routes overlapping create/list/get behavior through DocumentService', () => {
    const source = readFileSync(documentsRoutePath, 'utf8');

    expect(source).toContain("import { DocumentService } from '../services/documents.js'");
    expect(source).toContain('DocumentService.listVisibleDocuments');
    expect(source).toContain('DocumentService.getVisibleDocument');
    expect(source).toContain('DocumentService.createWikiDocument');
    expect(source).toContain('DocumentService.createDocument');
    expect(source).toContain('DocumentService.getDocumentAccess');
  });
});
