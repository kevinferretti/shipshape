import { Worker } from 'node:worker_threads';

export type DocumentBeforeCreateHookInput = {
  userId: string;
  workspaceId: string;
  title: string;
  documentType: string;
  parentId?: string | null;
  properties?: Record<string, unknown>;
  content?: unknown;
};

export type DocumentBeforeCreatePatch = {
  title?: string;
  properties?: Record<string, unknown>;
  content?: unknown;
};

export type DocumentBeforeCreatePlugin = {
  id: string;
  source: string;
};

export type InProcessPluginRuntimeOptions = {
  timeoutMs?: number;
  memoryLimitMb?: number;
};

const DEFAULT_TIMEOUT_MS = 250;
const DEFAULT_MEMORY_LIMIT_MB = 16;

const WORKER_SOURCE = `
  const { parentPort, workerData } = require('node:worker_threads');
  const vm = require('node:vm');

  async function run() {
    const sandbox = {
      context: Object.freeze(workerData.context),
      result: undefined,
    };
    const script = new vm.Script(
      '"use strict"; result = (async () => {\\n' + workerData.source + '\\n})();'
    );
    script.runInNewContext(sandbox, { timeout: workerData.timeoutMs });
    const patch = await sandbox.result;
    parentPort.postMessage({ ok: true, patch });
  }

  run().catch((error) => {
    parentPort.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  });
`;

export class InProcessPluginRuntime {
  private readonly plugins: DocumentBeforeCreatePlugin[] = [];
  private readonly timeoutMs: number;
  private readonly memoryLimitMb: number;

  constructor(options: InProcessPluginRuntimeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.memoryLimitMb = options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  }

  registerDocumentBeforeCreatePlugin(plugin: DocumentBeforeCreatePlugin): void {
    if (!plugin.id.trim()) {
      throw new Error('Plugin id is required');
    }
    if (!plugin.source.trim()) {
      throw new Error('Plugin source is required');
    }
    this.plugins.push(plugin);
  }

  clearDocumentBeforeCreatePlugins(): void {
    this.plugins.length = 0;
  }

  get documentBeforeCreatePluginCount(): number {
    return this.plugins.length;
  }

  async runDocumentBeforeCreate<T extends DocumentBeforeCreateHookInput>(input: T): Promise<T> {
    let next: DocumentBeforeCreateHookInput = cloneHookInput(input);

    for (const plugin of this.plugins) {
      const patch = await this.runPlugin(plugin, next);
      next = applyPatch(next, patch);
    }

    return next as T;
  }

  private runPlugin(
    plugin: DocumentBeforeCreatePlugin,
    context: DocumentBeforeCreateHookInput
  ): Promise<DocumentBeforeCreatePatch> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          source: plugin.source,
          context: { document: cloneHookInput(context) },
          timeoutMs: this.timeoutMs,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: this.memoryLimitMb,
        },
      });

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        reject(new Error(`Plugin ${plugin.id} exceeded ${this.timeoutMs}ms wall-clock limit`));
      }, this.timeoutMs + 1000);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        void worker.terminate();
        fn();
      };

      worker.once('message', (message: { ok: boolean; patch?: unknown; error?: string }) => {
        finish(() => {
          if (!message.ok) {
            reject(new Error(`Plugin ${plugin.id} failed: ${message.error ?? 'unknown error'}`));
            return;
          }
          resolve(validatePatch(plugin.id, message.patch));
        });
      });

      worker.once('error', (error) => {
        finish(() => reject(error));
      });

      worker.once('exit', (code) => {
        if (!settled && code !== 0) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Plugin ${plugin.id} exited with code ${code}`));
        }
      });
    });
  }
}

export const documentPluginRuntime = new InProcessPluginRuntime();

function cloneHookInput(input: DocumentBeforeCreateHookInput): DocumentBeforeCreateHookInput {
  return {
    ...input,
    properties: input.properties ? structuredClone(input.properties) : undefined,
    content: input.content === undefined ? undefined : structuredClone(input.content),
  };
}

function applyPatch(
  input: DocumentBeforeCreateHookInput,
  patch: DocumentBeforeCreatePatch
): DocumentBeforeCreateHookInput {
  return {
    ...input,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.properties !== undefined ? { properties: patch.properties } : {}),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
  };
}

function validatePatch(pluginId: string, value: unknown): DocumentBeforeCreatePatch {
  if (value === undefined || value === null) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error(`Plugin ${pluginId} returned a non-object patch`);
  }

  const patch: DocumentBeforeCreatePatch = {};
  if ('title' in value) {
    if (typeof value.title !== 'string' || value.title.trim() === '') {
      throw new Error(`Plugin ${pluginId} returned an invalid title patch`);
    }
    patch.title = value.title;
  }
  if ('properties' in value) {
    if (!isRecord(value.properties)) {
      throw new Error(`Plugin ${pluginId} returned an invalid properties patch`);
    }
    patch.properties = structuredClone(value.properties);
  }
  if ('content' in value) {
    patch.content = structuredClone(value.content);
  }

  return patch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
