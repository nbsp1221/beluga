import { randomUUID } from 'node:crypto';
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
  credentialsId: z.string().min(1).optional(),
});

const storedHttpConfigSchema = z.object({
  name: z.string(),
  transport: z.literal('streamable-http'),
  enabled: z.boolean(),
  url: z.string(),
  headerKeys: z.array(z.string()),
  credentialsId: z.string().min(1).optional(),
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
    onCommit?: () => void,
  ): Promise<void>;
  setEnabled(name: string, enabled: boolean): StoredMcpServerConfig;
  remove(name: string): Promise<boolean>;
  close(): void;
}

function sortedKeys(secrets: Record<string, string>): string[] {
  return Object.keys(secrets).sort();
}

function declaredSecretKeys(config: StoredMcpServerConfig): readonly string[] {
  return config.transport === 'stdio' ? config.envKeys : config.headerKeys;
}

export function withSecretKeys(
  config: StoredMcpServerConfig,
  secrets: Record<string, string>,
  credentialsId?: string,
): StoredMcpServerConfig {
  const keys = sortedKeys(secrets);
  if (config.transport === 'stdio') {
    const { credentialsId: _ignored, ...rest } = config;
    return {
      ...rest,
      envKeys: keys,
      ...(credentialsId ? { credentialsId } : {}),
    };
  }
  const { credentialsId: _ignored, ...rest } = config;
  return {
    ...rest,
    headerKeys: keys,
    ...(credentialsId ? { credentialsId } : {}),
  };
}

export function openMcpServerStore(databasePath: string, dataDir: string): McpServerStore {
  const db = new DatabaseSync(databasePath);
  const secretDir = join(dataDir, 'mcp-credentials');

  const secretPath = (credentialsId: string) => join(secretDir, `${credentialsId}.json`);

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

    const getConfig = (name: string): StoredMcpServerConfig | undefined => {
      const row = selectOne.get(name);
      return row ? parseRow(row.config) : undefined;
    };

    const writeSecretFile = async (
      secrets: Record<string, string>,
    ): Promise<string | undefined> => {
      if (Object.keys(secrets).length === 0) {
        return undefined;
      }
      const credentialsId = randomUUID();
      await mkdir(secretDir, { recursive: true, mode: 0o700 });
      await writeFile(secretPath(credentialsId), JSON.stringify(secrets), {
        flag: 'wx',
        mode: 0o600,
      });
      return credentialsId;
    };

    const removeSecretFile = async (credentialsId: string | undefined) => {
      if (!credentialsId) {
        return;
      }
      await rm(secretPath(credentialsId), { force: true }).catch(() => {
        console.error(`Could not remove MCP credentials file "${credentialsId}".`);
      });
    };

    const readSecrets = async (name: string): Promise<Record<string, string>> => {
      const config = getConfig(name);
      if (!config) {
        return {};
      }
      const expectedKeys = declaredSecretKeys(config);
      if (expectedKeys.length === 0 && !config.credentialsId) {
        return {};
      }
      if (!config.credentialsId) {
        throw new Error(
          `Saved credentials for MCP server "${name}" are missing. Re-enter them in Settings.`,
        );
      }

      let raw: string;
      try {
        raw = await readFile(secretPath(config.credentialsId), 'utf8');
      } catch (error) {
        throw new Error(
          `Saved credentials for MCP server "${name}" could not be read. Re-enter them in Settings.`,
          { cause: error },
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch (error) {
        throw new Error(
          `Saved credentials for MCP server "${name}" are corrupted. Re-enter them in Settings.`,
          { cause: error },
        );
      }

      const parsed = secretsFileSchema.safeParse(parsedJson);
      if (!parsed.success || expectedKeys.some((key) => !Object.hasOwn(parsed.data, key))) {
        throw new Error(
          `Saved credentials for MCP server "${name}" are invalid or incomplete. Re-enter them in Settings.`,
        );
      }
      return parsed.data;
    };

    return {
      listConfigs() {
        return selectAll.all().map((row) => parseRow(row.config));
      },
      getConfig,
      readSecrets,
      async create(config, secrets) {
        if (selectOne.get(config.name)) {
          throw new McpConflictError(`An MCP server named "${config.name}" already exists.`);
        }
        const credentialsId = await writeSecretFile(secrets);
        const normalized = withSecretKeys(config, secrets, credentialsId);
        const maxRow = selectMaxOrder.get();
        const nextOrder = Number(maxRow?.max_order ?? 0) + 1;

        try {
          insertRow.run(normalized.name, JSON.stringify(normalized), nextOrder);
        } catch (error) {
          await removeSecretFile(credentialsId);
          throw error;
        }
      },
      async update(name, config, secrets, onCommit) {
        const existing = getConfig(name);
        if (!existing) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        const nextCredentialsId = await writeSecretFile(secrets);
        const normalized = withSecretKeys({ ...config, name }, secrets, nextCredentialsId);

        try {
          updateRow.run(JSON.stringify(normalized), name);
        } catch (error) {
          await removeSecretFile(nextCredentialsId);
          throw error;
        }
        onCommit?.();
        await removeSecretFile(existing.credentialsId);
      },
      setEnabled(name, enabled) {
        const existing = getConfig(name);
        if (!existing) {
          throw new McpNotFoundError(`MCP server "${name}" was not found.`);
        }
        const updated: StoredMcpServerConfig = { ...existing, enabled };
        updateRow.run(JSON.stringify(updated), name);
        return updated;
      },
      async remove(name) {
        const existing = getConfig(name);
        if (!existing) {
          return false;
        }
        const result = deleteRow.run(name);
        if (!result.changes) {
          return false;
        }
        await removeSecretFile(existing.credentialsId);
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
