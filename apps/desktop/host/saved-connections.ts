import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeDesktopJson } from './desktop-storage.js';
import { validateSshTarget } from './ssh-config.js';

export interface SavedSshConnection {
  host: string;
  remotePort: number;
  lastConnectedAt: string;
}

const maxSavedConnections = 20;
const savedConnectionsFile = 'desktop-connections.json';

const savedSshEntrySchema = z.object({
  host: z.string().min(1),
  remotePort: z.number().int().min(1).max(65535),
  lastConnectedAt: z.iso.datetime(),
});

const savedConnectionsFileSchema = z.object({
  version: z.literal(1),
  ssh: z.array(savedSshEntrySchema).max(maxSavedConnections),
});

function entryIdentity(host: string, remotePort: number) {
  return `ssh://${host}:${remotePort}`;
}

export interface SavedConnectionsStore {
  load(): SavedSshConnection[];
  upsert(host: string, remotePort: number): void;
  remove(host: string, remotePort: number): void;
}

export function createSavedConnectionsStore(dataDir?: string): SavedConnectionsStore {
  if (!dataDir) {
    return {
      load: () => [],
      upsert: () => undefined,
      remove: () => undefined,
    };
  }

  const dir = dataDir;
  const filePath = join(dir, savedConnectionsFile);

  function readEntriesFromDisk(): SavedSshConnection[] {
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return [];
    }
    const parsed = savedConnectionsFileSchema.safeParse(json);
    if (!parsed.success) {
      return [];
    }
    const seen = new Set<string>();
    const valid: SavedSshConnection[] = [];
    for (const item of parsed.data.ssh) {
      const host = validateSshTarget(item.host);
      if (!host) {
        continue;
      }
      const key = entryIdentity(host, item.remotePort);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      valid.push({ host, remotePort: item.remotePort, lastConnectedAt: item.lastConnectedAt });
    }
    return valid;
  }

  function persist(next: SavedSshConnection[]) {
    writeDesktopJson(dir, savedConnectionsFile, { version: 1, ssh: next });
  }

  return {
    load() {
      try {
        return readEntriesFromDisk().map((entry) => ({ ...entry }));
      } catch {
        return [];
      }
    },
    upsert(host, remotePort) {
      const validated = validateSshTarget(host);
      if (!validated) {
        return;
      }
      const key = entryIdentity(validated, remotePort);
      const filtered = readEntriesFromDisk().filter(
        (item) => entryIdentity(item.host, item.remotePort) !== key,
      );
      const next: SavedSshConnection[] = [
        { host: validated, remotePort, lastConnectedAt: new Date().toISOString() },
        ...filtered,
      ].slice(0, maxSavedConnections);
      persist(next);
    },
    remove(host, remotePort) {
      const key = entryIdentity(host, remotePort);
      const current = readEntriesFromDisk();
      const next = current.filter((item) => entryIdentity(item.host, item.remotePort) !== key);
      if (next.length !== current.length) {
        persist(next);
      }
    },
  };
}
