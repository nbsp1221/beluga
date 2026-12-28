import type { Hono } from 'hono';
import {
  mcpServerCreateSchema,
  mcpServerNameSchema,
  mcpServerToggleSchema,
  mcpServerUpdateSchema,
  productRoutes,
} from '@workspace/protocol/host';
import { bodyLimit } from 'hono/body-limit';
import {
  McpConflictError,
  McpNotFoundError,
  type McpService,
  McpValidationError,
} from './contract.js';

const MAX_MCP_BODY_BYTES = 128 * 1024;

function errorResponse(error: unknown) {
  if (error instanceof McpValidationError) {
    return { status: 400 as const, message: error.message };
  }
  if (error instanceof McpNotFoundError) {
    return { status: 404 as const, message: error.message };
  }
  if (error instanceof McpConflictError) {
    return { status: 409 as const, message: error.message };
  }
  return undefined;
}

export function mountMcpRoutes(app: Hono, mcp: McpService) {
  const listPayload = () => ({ servers: mcp.list() });

  app.on(productRoutes.listMcpServers.method, productRoutes.listMcpServers.path, (c) =>
    c.json(listPayload()),
  );

  app.on(
    productRoutes.createMcpServer.method,
    productRoutes.createMcpServer.path,
    bodyLimit({ maxSize: MAX_MCP_BODY_BYTES }),
    async (c) => {
      const parsed = mcpServerCreateSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { error: parsed.error.issues[0]?.message ?? 'Check the MCP server settings.' },
          400,
        );
      }

      try {
        await mcp.create(parsed.data);
      } catch (error) {
        const mapped = errorResponse(error);
        if (mapped) {
          return c.json({ error: mapped.message }, mapped.status);
        }
        throw error;
      }
      return c.json(listPayload(), 201);
    },
  );

  app.on(
    productRoutes.updateMcpServer.method,
    productRoutes.updateMcpServer.path,
    bodyLimit({ maxSize: MAX_MCP_BODY_BYTES }),
    async (c) => {
      const nameResult = mcpServerNameSchema.safeParse(c.req.param('name'));
      if (!nameResult.success) {
        return c.json({ error: 'Invalid MCP server name.' }, 400);
      }
      const parsed = mcpServerUpdateSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { error: parsed.error.issues[0]?.message ?? 'Check the MCP server settings.' },
          400,
        );
      }

      try {
        await mcp.update(nameResult.data, parsed.data);
      } catch (error) {
        const mapped = errorResponse(error);
        if (mapped) {
          return c.json({ error: mapped.message }, mapped.status);
        }
        throw error;
      }
      return c.json(listPayload());
    },
  );

  app.on(
    productRoutes.toggleMcpServer.method,
    productRoutes.toggleMcpServer.path,
    bodyLimit({ maxSize: 1024 }),
    async (c) => {
      const nameResult = mcpServerNameSchema.safeParse(c.req.param('name'));
      if (!nameResult.success) {
        return c.json({ error: 'Invalid MCP server name.' }, 400);
      }
      const parsed = mcpServerToggleSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'Provide an enabled boolean.' }, 400);
      }

      try {
        await mcp.setEnabled(nameResult.data, parsed.data.enabled);
      } catch (error) {
        const mapped = errorResponse(error);
        if (mapped) {
          return c.json({ error: mapped.message }, mapped.status);
        }
        throw error;
      }
      return c.json(listPayload());
    },
  );

  app.on(
    productRoutes.reconnectMcpServer.method,
    productRoutes.reconnectMcpServer.path,
    async (c) => {
      const nameResult = mcpServerNameSchema.safeParse(c.req.param('name'));
      if (!nameResult.success) {
        return c.json({ error: 'Invalid MCP server name.' }, 400);
      }

      try {
        await mcp.reconnect(nameResult.data);
      } catch (error) {
        const mapped = errorResponse(error);
        if (mapped) {
          return c.json({ error: mapped.message }, mapped.status);
        }
        throw error;
      }
      return c.json(listPayload());
    },
  );

  app.on(productRoutes.deleteMcpServer.method, productRoutes.deleteMcpServer.path, async (c) => {
    const nameResult = mcpServerNameSchema.safeParse(c.req.param('name'));
    if (!nameResult.success) {
      return c.json({ error: 'Invalid MCP server name.' }, 400);
    }

    const removed = await mcp.remove(nameResult.data);
    if (!removed) {
      return c.json({ error: `MCP server "${nameResult.data}" was not found.` }, 404);
    }
    return c.json(listPayload());
  });
}
