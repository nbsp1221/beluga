import { z } from 'zod';

export const MCP_SERVERS_PATH = '/api/mcp-servers';
export const mcpToolsCapabilityId = 'mcp.tools';

export const mcpServerNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,32}$/, {
    message: 'Use 1 to 32 letters, numbers, hyphens, or underscores.',
  });

export const mcpEnvKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, {
    message: 'Environment variable names must start with a letter or underscore.',
  });

export const mcpHeaderKeySchema = z
  .string()
  .trim()
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/, {
    message: 'Enter a valid HTTP header name.',
  });

function isWellFormedUnicode(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

const mcpSecretValueSchema = z.string().max(4096).refine(isWellFormedUnicode, {
  message: 'Secret values must be valid Unicode strings.',
});

const mcpHeaderValueSchema = z
  .string()
  .max(4096)
  .refine((value) => isWellFormedUnicode(value) && !/[\r\n\0]/.test(value), {
    message: 'Header values must be valid Unicode strings without line breaks.',
  });

export const mcpHttpUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          !parsed.username &&
          !parsed.password
        );
      } catch {
        return false;
      }
    },
    { message: 'Use an HTTP or HTTPS URL without embedded credentials.' },
  );

const mcpCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((value) => !value.includes('\0'), {
    message: 'Command cannot contain null bytes.',
  });

const mcpArgsSchema = z
  .array(
    z
      .string()
      .max(4096)
      .refine((value) => !value.includes('\0'), {
        message: 'Arguments cannot contain null bytes.',
      }),
  )
  .max(128);

const mcpCwdSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((value) => !value.includes('\0'), {
    message: 'Working directory cannot contain null bytes.',
  });

const mcpEnvRecordSchema = z
  .record(mcpEnvKeySchema, mcpSecretValueSchema)
  .refine((record) => Object.keys(record).length <= 64, {
    message: 'Configure at most 64 environment variables.',
  });

const mcpHeadersRecordSchema = z
  .record(mcpHeaderKeySchema, mcpHeaderValueSchema)
  .refine((record) => Object.keys(record).length <= 64, {
    message: 'Configure at most 64 HTTP headers.',
  });

const stdioCreateSchema = z.strictObject({
  name: mcpServerNameSchema,
  transport: z.literal('stdio'),
  command: mcpCommandSchema,
  args: mcpArgsSchema.default([]),
  cwd: mcpCwdSchema.optional(),
  env: mcpEnvRecordSchema.optional(),
  enabled: z.boolean().default(true),
});

const httpCreateSchema = z.strictObject({
  name: mcpServerNameSchema,
  transport: z.literal('streamable-http'),
  url: mcpHttpUrlSchema,
  headers: mcpHeadersRecordSchema.optional(),
  enabled: z.boolean().default(true),
});

export const mcpServerCreateSchema = z.discriminatedUnion('transport', [
  stdioCreateSchema,
  httpCreateSchema,
]);

const stdioUpdateSchema = z.strictObject({
  transport: z.literal('stdio'),
  command: mcpCommandSchema,
  args: mcpArgsSchema.default([]),
  cwd: mcpCwdSchema.optional(),
  env: mcpEnvRecordSchema.optional(),
  keepEnvKeys: z.array(mcpEnvKeySchema).max(64).optional(),
  enabled: z.boolean().optional(),
});

const httpUpdateSchema = z.strictObject({
  transport: z.literal('streamable-http'),
  url: mcpHttpUrlSchema,
  headers: mcpHeadersRecordSchema.optional(),
  keepHeaderKeys: z.array(mcpHeaderKeySchema).max(64).optional(),
  enabled: z.boolean().optional(),
});

export const mcpServerUpdateSchema = z.discriminatedUnion('transport', [
  stdioUpdateSchema,
  httpUpdateSchema,
]);

export const mcpServerToggleSchema = z.strictObject({
  enabled: z.boolean(),
});

export const mcpServerStatusSchema = z.enum(['disabled', 'connecting', 'connected', 'error']);

export const mcpToolSummarySchema = z.object({
  name: z.string(),
  publicName: z.string(),
  description: z.string().optional(),
});

const mcpServerSummaryBaseSchema = z.object({
  name: mcpServerNameSchema,
  enabled: z.boolean(),
  status: mcpServerStatusSchema,
  serverVersion: z.string().optional(),
  tools: z.array(mcpToolSummarySchema),
  lastError: z.string().optional(),
});

export const mcpServerSummarySchema = z.discriminatedUnion('transport', [
  mcpServerSummaryBaseSchema.extend({
    transport: z.literal('stdio'),
    command: z.string(),
    args: z.array(z.string()),
    cwd: z.string().optional(),
    envKeys: z.array(z.string()),
  }),
  mcpServerSummaryBaseSchema.extend({
    transport: z.literal('streamable-http'),
    url: z.string(),
    headerKeys: z.array(z.string()),
  }),
]);

export const mcpServersResponseSchema = z.object({
  servers: z.array(mcpServerSummarySchema),
});

export type McpServerCreateInput = z.input<typeof mcpServerCreateSchema>;
export type McpServerCreate = z.infer<typeof mcpServerCreateSchema>;
export type McpServerUpdateInput = z.input<typeof mcpServerUpdateSchema>;
export type McpServerUpdate = z.infer<typeof mcpServerUpdateSchema>;
export type McpServerToggle = z.infer<typeof mcpServerToggleSchema>;
export type McpServerStatus = z.infer<typeof mcpServerStatusSchema>;
export type McpToolSummary = z.infer<typeof mcpToolSummarySchema>;
export type McpServerSummary = z.infer<typeof mcpServerSummarySchema>;
export type McpServersResponse = z.infer<typeof mcpServersResponseSchema>;
