#!/usr/bin/env node
/**
 * Ship MCP Server - Auto-generated from OpenAPI spec
 *
 * This server dynamically generates MCP tools by fetching the OpenAPI specification
 * from a running Ship instance. As the API changes, tools automatically stay in sync.
 *
 * Configuration is loaded from environment variables, ~/.codex/ship.env, ~/.ship/.env,
 * or ~/.claude/.env:
 *   SHIP_API_TOKEN=xxx
 *   SHIP_URL=https://ship.example.com
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";

// ============== Configuration ==============

interface Config {
  token: string;
  url: string;
}

function parseEnvFile(envPath: string): Partial<Config> {
  if (!existsSync(envPath)) {
    return {};
  }

  const content = readFileSync(envPath, "utf-8");
  const lines = content.split("\n");

  const config: Partial<Config> = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const normalized = trimmed.startsWith("export ") ? trimmed.substring("export ".length).trim() : trimmed;
    const equalsIndex = normalized.indexOf("=");
    if (equalsIndex === -1) continue;

    const key = normalized.substring(0, equalsIndex).trim();
    let value = normalized.substring(equalsIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.substring(1, value.length - 1);
    }

    if (key === "SHIP_API_TOKEN") {
      config.token = value;
    } else if (key === "SHIP_URL" || key === "SHIP_API_URL") {
      config.url = value;
    }
  }

  return config;
}

function loadConfig(): Config {
  const fileConfig: Partial<Config> = {};
  const envFileCandidates = [
    process.env.SHIP_ENV_FILE,
    join(homedir(), ".codex", "ship.env"),
    join(homedir(), ".ship", ".env"),
    join(homedir(), ".claude", ".env"),
  ].filter((path): path is string => Boolean(path));

  for (const envPath of envFileCandidates) {
    const parsedConfig = parseEnvFile(envPath);
    if (fileConfig.token === undefined && parsedConfig.token !== undefined) {
      fileConfig.token = parsedConfig.token;
    }
    if (fileConfig.url === undefined && parsedConfig.url !== undefined) {
      fileConfig.url = parsedConfig.url;
    }
  }

  const token = (process.env.SHIP_API_TOKEN || fileConfig.token || "").trim();
  const url = normalizeShipUrl(
    process.env.SHIP_URL ||
      process.env.SHIP_API_URL ||
      fileConfig.url ||
      "http://localhost:3001"
  );

  if (!token) {
    throw new Error("SHIP_API_TOKEN not found. Set it in the environment, ~/.codex/ship.env, ~/.ship/.env, or ~/.claude/.env.");
  }

  return { token, url };
}

function normalizeShipUrl(rawUrl: string): string {
  const url = rawUrl.trim().replace(/\/+$/, "");
  return url.endsWith("/api") ? url.slice(0, -"/api".length) : url;
}

// ============== OpenAPI Types (inline to avoid dependencies) ==============

interface OpenAPIObject {
  paths?: Record<string, PathItemObject>;
  components?: {
    schemas?: Record<string, SchemaObject>;
  };
}

interface PathItemObject {
  get?: OperationObject;
  post?: OperationObject;
  put?: OperationObject;
  patch?: OperationObject;
  delete?: OperationObject;
}

interface OperationObject {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: ParameterObject[];
  requestBody?: {
    content?: {
      "application/json"?: {
        schema?: SchemaObject | ReferenceObject;
      };
    };
  };
}

interface ParameterObject {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: SchemaObject | ReferenceObject;
}

interface SchemaObject {
  type?: string;
  description?: string;
  properties?: Record<string, SchemaObject | ReferenceObject>;
  required?: string[];
  items?: SchemaObject | ReferenceObject;
  enum?: unknown[];
}

interface ReferenceObject {
  $ref: string;
}

// ============== Tool Generation ==============

interface ToolOperation {
  method: string;
  path: string;
  operation: OperationObject;
}

// Map of tool name -> operation details
const toolOperations = new Map<string, ToolOperation>();

// Store config globally for use in executeToolCall
let CONFIG: Config;

/**
 * Fetch OpenAPI spec from the Ship instance
 */
async function fetchOpenAPISpec(url: string): Promise<OpenAPIObject> {
  const specUrl = `${url}/api/openapi.json`;
  console.error(`Fetching OpenAPI spec from ${specUrl}...`);

  const response = await fetch(specUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch OpenAPI spec: ${response.status} ${response.statusText}`
    );
  }

  return response.json() as Promise<OpenAPIObject>;
}

/**
 * Convert path to operationId-style string
 * e.g., "/accountability/action-items" -> "accountability_action_items"
 * e.g., "/projects/{id}" -> "projects_by_id"
 * e.g., "/issues/{id}/children" -> "issues_children"
 */
function pathToOperationId(method: string, path: string): string {
  // Replace {param} with descriptive suffix to avoid collisions
  // e.g., /projects/{id} vs /projects need different operationIds
  let cleanPath = path;

  // Check if path ends with a parameter like /{id}
  if (/\/\{[^}]+\}$/.test(path)) {
    cleanPath = path.replace(/\/\{[^}]+\}$/, "_by_id");
  }

  // Replace remaining {param} in middle of path with empty string
  cleanPath = cleanPath
    .replace(/\{[^}]+\}/g, "") // Remove middle {param}
    .replace(/\//g, "_") // / -> _
    .replace(/-/g, "_") // - -> _
    .replace(/_+/g, "_") // Collapse multiple _
    .replace(/^_|_$/g, ""); // Trim leading/trailing _

  return `${method}_${cleanPath}`;
}

/**
 * Convert OpenAPI operationId to MCP tool name
 */
function toToolName(operationId: string): string {
  if (operationId.includes("_")) {
    return `ship_${operationId}`;
  }
  return `ship_${operationId.replace(/([A-Z])/g, "_$1").toLowerCase()}`;
}

/**
 * Check if a schema is a reference object
 */
function isReference(
  schema: SchemaObject | ReferenceObject
): schema is ReferenceObject {
  return "$ref" in schema;
}

/**
 * Resolve a $ref to its schema definition
 */
function resolveRef(
  ref: string,
  spec: OpenAPIObject
): SchemaObject | undefined {
  const parts = ref.split("/");
  if (
    parts[0] !== "#" ||
    parts[1] !== "components" ||
    parts[2] !== "schemas"
  ) {
    return undefined;
  }
  const schemaName = parts[3];
  if (!schemaName || !spec.components?.schemas) {
    return undefined;
  }
  return spec.components.schemas[schemaName] as SchemaObject | undefined;
}

/**
 * Convert OpenAPI schema to JSON Schema for MCP tool input
 */
function openApiToJsonSchema(
  schema: SchemaObject | ReferenceObject | undefined,
  spec: OpenAPIObject
): Record<string, unknown> {
  if (!schema) {
    return { type: "object", properties: {} };
  }

  if (isReference(schema)) {
    const resolved = resolveRef(schema.$ref, spec);
    if (resolved) {
      return openApiToJsonSchema(resolved, spec);
    }
    return { type: "object", properties: {} };
  }

  const result: Record<string, unknown> = {};

  if (schema.type) {
    result.type = schema.type;
  }

  if (schema.description) {
    result.description = schema.description;
  }

  if (schema.enum) {
    result.enum = schema.enum;
  }

  if (schema.properties) {
    result.properties = {};
    for (const [key, prop] of Object.entries(schema.properties)) {
      (result.properties as Record<string, unknown>)[key] = openApiToJsonSchema(
        prop as SchemaObject | ReferenceObject,
        spec
      );
    }
  }

  if (schema.required) {
    result.required = schema.required;
  }

  if (schema.items) {
    result.items = openApiToJsonSchema(
      schema.items as SchemaObject | ReferenceObject,
      spec
    );
  }

  return result;
}

/**
 * Build MCP tool input schema from OpenAPI operation
 */
function buildInputSchema(
  operation: OperationObject,
  spec: OpenAPIObject
): Tool["inputSchema"] {
  const properties: Record<string, object> = {};
  const required: string[] = [];

  // Add path and query parameters
  if (operation.parameters) {
    for (const param of operation.parameters) {
      if (param.name && param.schema) {
        const paramSchema = openApiToJsonSchema(
          param.schema as SchemaObject | ReferenceObject,
          spec
        );
        if (param.description) {
          paramSchema.description = param.description;
        }
        properties[param.name] = paramSchema as object;
        if (param.required) {
          required.push(param.name);
        }
      }
    }
  }

  // Add request body properties
  if (operation.requestBody?.content?.["application/json"]?.schema) {
    const bodySchema = openApiToJsonSchema(
      operation.requestBody.content["application/json"]
        .schema as SchemaObject | ReferenceObject,
      spec
    );

    if (bodySchema.properties && typeof bodySchema.properties === "object") {
      for (const [key, value] of Object.entries(bodySchema.properties)) {
        properties[key] = value as object;
      }
    }
    if (Array.isArray(bodySchema.required)) {
      required.push(...bodySchema.required);
    }
  }

  return {
    type: "object" as const,
    properties,
    required: required.length > 0 ? required : undefined,
  };
}

/**
 * Generate MCP tools from OpenAPI spec
 */
function generateTools(openApiSpec: OpenAPIObject): Tool[] {
  const tools: Tool[] = [];

  for (const [path, pathItem] of Object.entries(openApiSpec.paths || {})) {
    if (!pathItem) continue;

    const methods = ["get", "post", "put", "patch", "delete"] as const;

    for (const method of methods) {
      const operation = pathItem[method] as OperationObject | undefined;
      if (!operation) continue;

      const operationId =
        operation.operationId || pathToOperationId(method, path);
      const toolName = toToolName(operationId);
      const description = [
        operation.summary,
        operation.description,
        `[${method.toUpperCase()} ${path}]`,
      ]
        .filter(Boolean)
        .join("\n\n");

      toolOperations.set(toolName, { method, path, operation });

      tools.push({
        name: toolName,
        description,
        inputSchema: buildInputSchema(operation, openApiSpec),
      });
    }
  }

  return tools;
}

/**
 * Execute an API call based on tool name and arguments
 */
async function executeToolCall(
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const toolOp = toolOperations.get(toolName);
  if (!toolOp) {
    throw new Error(`Unknown tool: ${toolName}`);
  }

  const { method, path, operation } = toolOp;

  // Build URL with path parameters replaced
  let url = `${CONFIG.url}/api${path}`;
  const queryParams: Record<string, string> = {};
  const bodyParams: Record<string, unknown> = {};

  // Categorize arguments into path, query, and body params
  if (operation.parameters) {
    for (const param of operation.parameters) {
      const value = args[param.name];
      if (value !== undefined) {
        if (param.in === "path") {
          url = url.replace(`{${param.name}}`, encodeURIComponent(String(value)));
        } else if (param.in === "query") {
          queryParams[param.name] = String(value);
        }
      }
    }
  }

  // Remaining args go to body (for POST/PUT/PATCH)
  const paramNames = new Set(
    (operation.parameters || []).map((p) => p.name)
  );
  for (const [key, value] of Object.entries(args)) {
    if (!paramNames.has(key)) {
      bodyParams[key] = value;
    }
  }

  // Build query string
  const queryString = new URLSearchParams(queryParams).toString();
  if (queryString) {
    url += `?${queryString}`;
  }

  // Make the request
  const fetchOptions: RequestInit = {
    method: method.toUpperCase(),
    headers: {
      Authorization: `Bearer ${CONFIG.token}`,
      "Content-Type": "application/json",
    },
  };

  if (
    ["post", "put", "patch"].includes(method) &&
    Object.keys(bodyParams).length > 0
  ) {
    fetchOptions.body = JSON.stringify(bodyParams);
  }

  console.error(`[MCP] ${method.toUpperCase()} ${url}`);

  const response = await fetch(url, fetchOptions);

  // Handle non-OK responses before trying to parse JSON
  if (!response.ok) {
    const text = await response.text();
    console.error(`[MCP] Error ${response.status}: ${text.substring(0, 200)}`);

    // Try to parse as JSON for structured error, fall back to text
    let errorMessage: string;
    try {
      const errorData = JSON.parse(text);
      errorMessage = JSON.stringify(errorData);
    } catch {
      errorMessage = text.substring(0, 500);
    }
    throw new Error(`API error ${response.status}: ${errorMessage}`);
  }

  const data = await response.json();
  return data;
}

// ============== Main ==============

async function main() {
  // Load configuration from env vars or supported local env files.
  CONFIG = loadConfig();

  // Fetch OpenAPI spec from Ship instance
  const openApiSpec = await fetchOpenAPISpec(CONFIG.url);

  // Generate tools from spec
  const mcpTools = generateTools(openApiSpec);
  console.error(`Generated ${mcpTools.length} tools from OpenAPI spec`);

  // Create the MCP server
  const server = new Server(
    {
      name: "ship",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Handle list tools request
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: mcpTools };
  });

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      const result = await executeToolCall(
        name,
        (args || {}) as Record<string, unknown>
      );

      return {
        content: [
          {
            type: "text",
            text:
              typeof result === "string"
                ? result
                : JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      return {
        content: [
          {
            type: "text",
            text: `Error: ${message}`,
          },
        ],
        isError: true,
      };
    }
  });

  // Connect transport and start
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Ship MCP server running on ${CONFIG.url}`);
}

main().catch((error) => {
  console.error("Failed to start Ship MCP server:", error);
  process.exit(1);
});
