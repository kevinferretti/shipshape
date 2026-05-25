import fsp from 'node:fs/promises';
import path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ArtifactRecord, NormalizedAuditRun } from '@ship/audit-schema';
import { contentTypeForPath, pathExists } from './fs-utils.js';

export interface UploadArtifactsOptions {
  bucket: string;
  region?: string;
  runDir: string;
  normalized: NormalizedAuditRun;
  allowUnsanitized?: boolean;
}

export async function uploadArtifacts(options: UploadArtifactsOptions): Promise<ArtifactRecord[]> {
  const client = new S3Client({ region: options.region ?? process.env.AWS_REGION ?? process.env.AUDIT_AWS_REGION });
  const uploaded: ArtifactRecord[] = [];
  for (const artifact of options.normalized.artifacts) {
    if (!options.allowUnsanitized && artifact.redaction_status !== 'sanitized' && artifact.redaction_status !== 'redacted') {
      throw new Error(`Refusing to upload unsanitized audit artifact: ${artifact.path}`);
    }
    if (!artifact.object_key) {
      uploaded.push(artifact);
      continue;
    }
    const absolutePath = path.join(options.runDir, artifact.path);
    if (!(await pathExists(absolutePath))) {
      throw new Error(`Artifact index references a missing file: ${absolutePath}`);
    }
    await client.send(new PutObjectCommand({
      Bucket: options.bucket,
      Key: artifact.object_key,
      Body: await fsp.readFile(absolutePath),
      ContentType: artifact.content_type ?? contentTypeForPath(artifact.path),
      Tagging: new URLSearchParams({
        retention_class: artifact.retention_class,
        redaction_status: artifact.redaction_status,
      }).toString(),
      Metadata: {
        run_id: options.normalized.run.run_id,
        suite: artifact.suite,
        category: artifact.category ?? '',
        retention_class: artifact.retention_class,
        redaction_status: artifact.redaction_status,
      },
    }));
    uploaded.push(artifact);
  }
  return uploaded;
}
