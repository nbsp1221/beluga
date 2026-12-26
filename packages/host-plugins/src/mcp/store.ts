import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { McpConflictError, McpNotFoundError } from './contract.js';

const storedStdioConfigSchema = z.object({
  name: z.string(),
  transport: z.literal('stdio'),
  enabled: z.boolean(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string().optional(),
  envKeys: z.array(z.string()),
});

const storedHttpConfigSchema = z.object({
  name: z.string(),
  transport: z.literal('streamable-http'),
  enabled: z.boolean(),
  url: z.string(),
  headerKeys: z.array(z.string()),
});

const storedConfigSchema = z.discriminatedUnion('transport', [
  storedStdioConfigSchema,
  storedHttpConfigSchema,
]);

export type StoredMcpServerConfig = z.infer<typeof storedConfigSchema>;

const secretsFileSchema = z.record(z.string(), z.string());

export interface McpServerStore {
  listConfigs(): StoredMcpServerConfig[];
  getConfig(name: string): StoredMcpServerConfig | undefined;
  readSecrets(name: string): Promise<Record<string, string>>;
  create(config: StoredMcpServerConfig, secrets: Record<string, string>): Promise<void>;
  update(
    name: string,
    config: StoredMcpServerConfig,
    secrets: Record<string, string>,
  ): Promise<void>;
  setEnabled(name: string, enabled: boolean): StoredMcpServerConfig;
  remove(name: string): Promise<boolean>;
  close(): void;
}

function sortedKeys(secrets: Record<string, string>): string[] {
  return Object.keys(secrets).sort();
}

export function withSecretKeys(
  config: StoredMcpServerConfig,
  secrets: Record<string, string>,
): StoredMcpServerConfig {
  const keys = sortedKeys(secrets);
  return config.transport === 'stdio'
    ? { ...config, envKeys: keys }
    : { ...config, headerKeys: keys };
}

export function openMcpServerStore(databasePath: string, dataDir: string): McpServerStore {
  const db = new DatabaseSync(databasePath);
  const secretDir = join(dataDir, 'mcp-credentials');

  const secretPath = (name: string) => join(secretDir, `${name}.json`);

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        name TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        created_order INTEGER NOT NULL
      )
    `);

    const selectAll = db.prepare(
      'SELECT config FROM mcp_servers ORDER BY created_order ASC, name ASC',
    );
    const selectOne = db.prepare('SELECT config FROM mcp_servers WHERE name = ?');
    const selectMaxOrder = db.prepare(
      'SELECT COALESCE(MAX(created_order), 0) AS max_order FROM mcp_servers',
    );
    const insertRow = db.prepare(
      'INSERT INTO mcp_servers (name, config, created_order) VALUES (?, ?, ?)',
    );
    const updateRow = db.prepare('UPDATE mcp_servers SET config = ? WHERE name = ?');
    const deleteRow = db.prepare('DELETE FROM mcp_servers WHERE name = ?');

    const parseRow = (value: unknown): StoredMcpServerConfig =>
      storedConfigSchema.parse(JSON.parse(String(value)));

    const readSecrets = async (name: string): Promise<Record<string, string>> => {
      const raw = await readFile(secretPath(name), 'utf8').catch(() => undefined);
      if (!raw) {
        return {};
      }
      const parsed = secretsFileSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : {};
    };

    const writeSecrets = async (name: string, secrets: Record<string, string>) => {
      if (Object.keys(secrets).length === 0) {
        await rm(secretPath(name), { force: true });
        return;
      }
      await mkdir(secretDir, { recursive: true, mode: 0o700 });
      await writeFile(secretPath(name), JSON.stringify(secrets), { mode: 0o600 });
    };

    return {
      listConfigs() {
        return selectAll.all().map((row) => parseRow(row.config));
      },
      getConfig(name) {
        const row = selectOne.get(name);
        return row ? parseRow(row.config) : undefined;
      },
      readSecrets,
      async create(config, secrets) {
        if (selectOne.get(config.name)) {
          throw new McpConflictError(`An MCP server named "${config.name}" already exists.`);
        }
        const normalized = withSecretKeys(config, secrets);
        const maxRow = selectMaxOrder.get();
        const nextOrder = Number(maxRow?.max_order ?? 0) + 1;

        await writeSecrets(normalized.name, secrets);
        try {
          insertRow.run(normalized.name, JSON.stringify(normalized), nextOrder);
        } catch (error) {
          await rm(secretPath(normalized.name), { force: true }).catch(() => {});
          throw error;
        }
      },
      async update(name, config, secrets) {
        const existing = selectOne.get(name);
        if (!existing) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        const previousSecrets = await readSecrets(name).catch(() => ({}));
        const normalized = withSecretKeys({ ...config, name }, secrets);

        await writeSecrets(name, secrets);
        try {
          updateRow.run(JSON.stringify(normalized), name);
        } catch (error) {
          await writeSecrets(name, previousSecrets).catch(() => {});
          throw error;
        }
      },
      setEnabled(name, enabled) {
        const row = selectOne.get(name);
        if (!row) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        const updated: StoredMcpServerConfig = { ...parseRow(row.config), enabled };
        updateRow.run(JSON.stringify(updated), name);
        return updated;
      },
      async remove(name) {
        const result = deleteRow.run(name);
        if (!result.changes) {
          return false;
        }
        await rm(secretPath(name), { force: true }).catch(() => {
          console.error(`Could not remove MCP credentials for "${name}".`);
        });
        return true;
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
