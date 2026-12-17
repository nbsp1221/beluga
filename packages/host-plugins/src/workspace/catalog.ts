import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentPreset, SessionSummary } from '@workspace/protocol/host';
import {
  type AccessMode,
  type RunSettings,
  type UpdateSessionInput,
  accessModeSchema,
  defaultModelSchema,
  runSettingsSchema,
  workspaceSchema,
} from '@workspace/protocol/host';
import { applyMigrations, withTransaction } from '../sqlite/services.js';
import { resolveFolder } from './folders.js';
import { createAgentPresetCatalog } from './preset-catalog.js';

const tables = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
    archived_at TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, title TEXT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    preset_id TEXT NOT NULL, preset_version INTEGER NOT NULL,
    model_id TEXT NOT NULL, effort TEXT NOT NULL, access_mode TEXT NOT NULL,
    model_revision INTEGER NOT NULL DEFAULT 0,
    pinned_at TEXT,
    archived_at TEXT,
    FOREIGN KEY (preset_id, preset_version) REFERENCES agent_preset_revisions(id, version)
  );
  CREATE TABLE IF NOT EXISTS model_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_activity (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    last_activity_at TEXT NOT NULL,
    unread_completion TEXT
  );
  CREATE INDEX IF NOT EXISTS session_activity_recent
    ON session_activity(last_activity_at DESC, session_id DESC) WHERE unread_completion IS NULL;
`;

type RegisteredWorkspace = { id: string; name: string; path: string };

export function workspaceCatalogPath(databasePath: string) {
  return `${databasePath}.catalog`;
}

export function openWorkspaceCatalog(catalogPath: string) {
  const db = new DatabaseSync(catalogPath);
  try {
    return { catalog: createWorkspaceCatalog(db), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function ensureColumns(db: DatabaseSync) {
  const hasColumn = (table: 'sessions' | 'workspaces', name: string) =>
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((row) => row.name === name);

  if (!hasColumn('workspaces', 'archived_at')) {
    db.exec('ALTER TABLE workspaces ADD COLUMN archived_at TEXT');
  }
  if (!hasColumn('sessions', 'pinned_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN pinned_at TEXT');
  }
  if (!hasColumn('sessions', 'archived_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN archived_at TEXT');
  }
}

export function createWorkspaceCatalog(db: DatabaseSync) {
  const presets = createAgentPresetCatalog(db);
  applyMigrations(db, [
    (database) => {
      database.exec(tables);
      ensureColumns(database);
    },
  ]);

  const readPreferences = db.prepare('SELECT value FROM model_preferences WHERE id = 1');
  const writePreferences = db.prepare(
    'INSERT INTO model_preferences VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value',
  );

  const selectWorkspaces = db.prepare(
    'SELECT id, name, path FROM workspaces WHERE archived_at IS NULL ORDER BY rowid',
  );
  const selectAllSessions = db.prepare(
    'SELECT rowid AS created_order, * FROM sessions ORDER BY (archived_at IS NOT NULL), (pinned_at IS NULL), pinned_at DESC, rowid DESC',
  );
  const selectWorkspaceByPath = db.prepare(
    'SELECT id, name, path, archived_at FROM workspaces WHERE path = ?',
  );
  const upsertWorkspace = db.prepare(`
    INSERT INTO workspaces (id, name, path, archived_at) VALUES (?, ?, ?, NULL)
    ON CONFLICT(path) DO UPDATE SET archived_at = NULL
  `);
  const selectWorkspaceById = db.prepare(
    'SELECT id, name, path FROM workspaces WHERE id = ? AND archived_at IS NULL',
  );
  const restoreWorkspaceById = db.prepare('UPDATE workspaces SET archived_at = NULL WHERE id = ?');
  const archiveWorkspaceById = db.prepare('UPDATE workspaces SET archived_at = ? WHERE id = ?');
  const selectWorkspaceSessionIds = db.prepare(
    'SELECT id FROM sessions WHERE workspace_id = ? AND archived_at IS NULL',
  );
  const archiveWorkspaceSessions = db.prepare(
    'UPDATE sessions SET archived_at = coalesce(archived_at, ?), pinned_at = NULL WHERE workspace_id = ?',
  );
  const clearWorkspaceUnread = db.prepare(
    'UPDATE session_activity SET unread_completion = NULL WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id = ?)',
  );

  const insertSession = db.prepare(
    'INSERT INTO sessions (id, workspace_id, preset_id, preset_version, model_id, effort, access_mode) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
  );
  const updateRunSettings = db.prepare(
    'UPDATE sessions SET model_revision = model_revision + (model_id <> ?), model_id = ?, effort = ? WHERE id = ?',
  );
  const selectContextModel = db.prepare(
    'SELECT model_id, model_revision FROM sessions WHERE id = ?',
  );
  const selectSession = db.prepare('SELECT rowid AS created_order, * FROM sessions WHERE id = ?');
  const updateAccessMode = db.prepare('UPDATE sessions SET access_mode = ? WHERE id = ?');
  const updateSessionTitle = db.prepare('UPDATE sessions SET title = ? WHERE id = ?');
  const updateSessionPinned = db.prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?');
  const updateSessionArchived = db.prepare(
    'UPDATE sessions SET archived_at = ?, pinned_at = CASE WHEN ? IS NOT NULL THEN NULL ELSE pinned_at END WHERE id = ?',
  );
  const clearSessionUnread = db.prepare(
    'UPDATE session_activity SET unread_completion = NULL WHERE session_id = ?',
  );
  const selectSessionWorkspacePath = db.prepare(`SELECT w.path FROM sessions AS s
    JOIN workspaces AS w ON w.id = s.workspace_id
    WHERE s.id = ?`);
  const updateFirstTitle = db.prepare(
    'UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL',
  );
  const selectActivity = db.prepare(`
    WITH active_activity AS (
      SELECT a.* FROM session_activity AS a
      JOIN sessions AS s ON s.id = a.session_id
      WHERE s.archived_at IS NULL
    ),
    recent AS (
      SELECT * FROM active_activity
      WHERE unread_completion IS NULL
        AND session_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY last_activity_at DESC, session_id DESC LIMIT ?
    )
    SELECT * FROM active_activity WHERE unread_completion IS NOT NULL
    UNION ALL SELECT * FROM recent
  `);
  const recordActivity = db.prepare(`INSERT INTO session_activity VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      last_activity_at = excluded.last_activity_at,
      unread_completion = coalesce(excluded.unread_completion, session_activity.unread_completion)`);
  const acknowledgeCompletion = db.prepare(
    'UPDATE session_activity SET unread_completion = NULL WHERE session_id = ? AND unread_completion = ?',
  );

  const getPreset = (row: Record<string, unknown>) =>
    presets.get(String(row.preset_id), Number(row.preset_version));

  function summary(row: Record<string, unknown>): SessionSummary {
    const preset = getPreset(row);
    if (!preset) {
      throw new Error('The stored agent preset revision is unavailable.');
    }

    return {
      id: String(row.id),
      title: typeof row.title === 'string' ? row.title : null,
      workspaceId: String(row.workspace_id),
      agentPresetId: preset.id,
      agentPresetName: preset.name,
      agentPresetVersion: preset.version,
      agentPresetCapabilities: preset.capabilities,
      accessMode: accessModeSchema.parse(row.access_mode),
      runSettings: runSettingsSchema.parse({ model: row.model_id, effort: row.effort }),
      createdOrder: Number(row.created_order),
      pinnedAt: typeof row.pinned_at === 'string' ? row.pinned_at : null,
      archivedAt: typeof row.archived_at === 'string' ? row.archived_at : null,
    };
  }

  const readHostPreferences = (): {
    defaultModel: string | null;
    defaultAccessMode: AccessMode;
  } => {
    const row = readPreferences.get();
    if (!row) {
      return { defaultModel: null, defaultAccessMode: 'read-only' };
    }

    const value: unknown = JSON.parse(String(row.value));
    const record = value && typeof value === 'object' ? value : {};
    const defaultModel =
      'defaultModel' in record ? defaultModelSchema.parse(record.defaultModel) : null;
    const defaultAccessMode =
      'defaultAccessMode' in record
        ? accessModeSchema.parse(record.defaultAccessMode)
        : 'read-only';
    return { defaultModel, defaultAccessMode };
  };

  return {
    presets,
    listActivity(runningIds: readonly string[], recentLimit: number) {
      return selectActivity.all(JSON.stringify(runningIds), recentLimit).map((row) => ({
        sessionId: String(row.session_id),
        lastActivityAt: String(row.last_activity_at),
        unreadCompletion:
          typeof row.unread_completion === 'string' ? row.unread_completion : undefined,
      }));
    },
    recordActivity(sessionId: string, timestamp: string, completion: string | null = null) {
      recordActivity.run(sessionId, timestamp, completion);
    },
    acknowledgeCompletion(sessionId: string, submissionId: string) {
      acknowledgeCompletion.run(sessionId, submissionId);
    },
    defaultModel(): string | null {
      return readHostPreferences().defaultModel;
    },
    saveDefaultModel(defaultModel: string | null) {
      withTransaction(db, () => {
        const current = readHostPreferences();
        writePreferences.run(JSON.stringify({ ...current, defaultModel }));
      });
    },
    defaultAccessMode(): AccessMode {
      return readHostPreferences().defaultAccessMode;
    },
    saveDefaultAccessMode(defaultAccessMode: AccessMode) {
      withTransaction(db, () => {
        const current = readHostPreferences();
        writePreferences.run(JSON.stringify({ ...current, defaultAccessMode }));
      });
    },
    list: () => ({
      workspaces: selectWorkspaces.all().map((row) => workspaceSchema.parse(row)),
      sessions: selectAllSessions.all().map(summary),
    }),
    add(this: void, folder: string) {
      const existing = selectWorkspaceByPath.get(folder);
      const created = !existing || existing.archived_at !== null;
      upsertWorkspace.run(crypto.randomUUID(), path.basename(folder) || folder, folder);
      const saved = selectWorkspaceByPath.get(folder);
      return {
        workspace: workspaceSchema.parse(
          saved ? { id: saved.id, name: saved.name, path: saved.path } : saved,
        ),
        created,
      };
    },
    workspaceSessionIds(workspaceId: string) {
      return selectWorkspaceSessionIds.all(workspaceId).map((row) => String(row.id));
    },
    removeWorkspace(id: string) {
      const existing = selectWorkspaceById.get(id);
      if (!existing) {
        return false;
      }
      const now = new Date().toISOString();
      return withTransaction(db, () => {
        archiveWorkspaceById.run(now, id);
        archiveWorkspaceSessions.run(now, id);
        clearWorkspaceUnread.run(id);
        return true;
      });
    },
    updateSession(id: string, patch: UpdateSessionInput): SessionSummary | undefined {
      const existing = selectSession.get(id);
      if (!existing) {
        return undefined;
      }
      const now = new Date().toISOString();
      withTransaction(db, () => {
        if (patch.title !== undefined) {
          updateSessionTitle.run(patch.title, id);
        }
        if (patch.pinned !== undefined) {
          updateSessionPinned.run(patch.pinned ? now : null, id);
        }
        if (patch.archived !== undefined) {
          const archivedAt = patch.archived ? now : null;
          updateSessionArchived.run(archivedAt, archivedAt, id);
          if (patch.archived) {
            clearSessionUnread.run(id);
          } else {
            restoreWorkspaceById.run(String(existing.workspace_id));
          }
        }
      });
      const updated = selectSession.get(id);
      return updated ? summary(updated) : undefined;
    },
    find(id: string) {
      const row = selectWorkspaceById.get(id);
      return row ? workspaceSchema.parse(row) : undefined;
    },
    async canStartSession(workspace: RegisteredWorkspace) {
      return (await resolveFolder(workspace.path).catch(() => null)) === workspace.path;
    },
    createSession(
      workspaceId: string,
      preset: AgentPreset,
      id: string,
      settings: RunSettings,
      accessMode: AccessMode = 'read-only',
    ): SessionSummary {
      if (!selectWorkspaceById.get(workspaceId)) {
        throw new Error('Workspace is not active.');
      }
      insertSession.run(
        id,
        workspaceId,
        preset.id,
        preset.version,
        settings.model,
        settings.effort,
        accessMode,
      );
      const row = selectSession.get(id);
      if (!row) {
        throw new Error('The new session could not be loaded.');
      }
      return summary(row);
    },
    findSession(id: string) {
      const row = selectSession.get(id);
      if (row) {
        return summary(row);
      }
    },
    setRunSettings(id: string, settings: RunSettings) {
      return updateRunSettings.run(settings.model, settings.model, settings.effort, id).changes > 0;
    },
    contextModel(id: string) {
      const row = selectContextModel.get(id);
      return row
        ? { model: String(row.model_id), revision: Number(row.model_revision) }
        : undefined;
    },
    sessionPreset(id: string) {
      const row = selectSession.get(id);
      if (row) {
        return getPreset(row);
      }
    },
    sessionAccessMode(this: void, id: string) {
      const row = selectSession.get(id);
      return row ? accessModeSchema.parse(row.access_mode) : undefined;
    },
    setAccessMode(id: string, mode: AccessMode) {
      return updateAccessMode.run(mode, id).changes > 0;
    },
    workspaceRootForSession(this: void, id: string) {
      const value = selectSessionWorkspacePath.get(id)?.path;
      return typeof value === 'string' ? value : undefined;
    },
    setFirstTitle: (id: string, value: string) => updateFirstTitle.run(value, id),
  };
}
