import { createHash } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/client';
import type { McpBoundTool } from './contract.js';

const MAX_PUBLIC_TOOL_NAME_LENGTH = 64;
const HASH_LENGTH = 12;
const SAFE_TOOL_SEGMENT = /^[A-Za-z0-9_-]+$/;

export function toPublicMcpToolName(serverName: string, rawName: string): string {
  const prefix = `mcp__${serverName}__`;
  const direct = `${prefix}${rawName}`;
  if (
    !serverName.includes('__') &&
    !serverName.endsWith('_') &&
    !rawName.includes('__') &&
    !rawName.startsWith('_') &&
    SAFE_TOOL_SEGMENT.test(rawName) &&
    direct.length <= MAX_PUBLIC_TOOL_NAME_LENGTH
  ) {
    return direct;
  }

  const digest = createHash('sha256')
    .update(`${serverName}\0${rawName}`)
    .digest('hex')
    .slice(0, HASH_LENGTH);
  const sanitized = rawName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
  const maxSegmentLength = Math.max(
    1,
    MAX_PUBLIC_TOOL_NAME_LENGTH - prefix.length - 1 - HASH_LENGTH,
  );
  return `${prefix}${sanitized.slice(0, maxSegmentLength)}_${digest}`;
}

export function normalizeToolInputSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(schema));
  if (record.type === undefined) {
    record.type = 'object';
  }
  if (record.type === 'object' && record.properties === undefined) {
    record.properties = {};
  }
  return record;
}

export function buildMcpToolEntries(
  serverName: string,
  generation: number,
  tools: readonly Tool[],
): Map<string, McpBoundTool> {
  const byPublicName = new Map<string, McpBoundTool>();
  const seenRawNames = new Set<string>();

  for (const tool of tools) {
    if (!tool.name || seenRawNames.has(tool.name)) {
      throw new Error(`MCP server "${serverName}" advertised a duplicate or empty tool name.`);
    }
    seenRawNames.add(tool.name);

    const publicName = toPublicMcpToolName(serverName, tool.name);
    if (byPublicName.has(publicName)) {
      throw new Error(`MCP server "${serverName}" produced a colliding tool name: ${publicName}.`);
    }

    byPublicName.set(publicName, {
      serverName,
      generation,
      rawName: tool.name,
      publicName,
      description: tool.description?.trim() || `Call MCP tool ${tool.name} on ${serverName}.`,
      inputSchema: normalizeToolInputSchema(tool.inputSchema),
    });
  }

  return byPublicName;
}
