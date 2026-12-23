import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ConversationMeta } from '../types';

export interface MetadataFileSchema {
  version: 1;
  items: Record<string, ConversationMeta>;
}

export function resolveDisplayTitle(meta: Pick<ConversationMeta, 'customTitle' | 'aiTitle' | 'originalTitle'>): string {
  const custom = meta.customTitle?.trim();
  if (custom) {
    return custom;
  }
  const ai = meta.aiTitle?.trim();
  if (ai) {
    return ai;
  }
  return meta.originalTitle;
}

export class MetadataStore {
  private readonly filePath: string;
  private items: Record<string, ConversationMeta> = {};
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(storageDir: string) {
    this.filePath = path.join(storageDir, 'metadata.json');
  }

  async load(force = false): Promise<void> {
    if (this.loaded && !force) {
      return;
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<MetadataFileSchema>;
      if (parsed && parsed.items && typeof parsed.items === 'object') {
        this.items = parsed.items;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.items = {};
      }
    }
    this.loaded = true;
  }

  get(conversationId: string): ConversationMeta | undefined {
    const item = this.items[conversationId];
    return item ? { ...item } : undefined;
  }

  getAll(): ConversationMeta[] {
    return Object.values(this.items).map((item) => ({ ...item }));
  }

  async set(meta: ConversationMeta): Promise<void> {
    await this.load();
    this.items[meta.conversationId] = { ...meta };
    await this.persist();
  }

  async update(
    conversationId: string,
    updater: (current: ConversationMeta | undefined) => ConversationMeta | undefined,
  ): Promise<ConversationMeta | undefined> {
    await this.load();
    const next = updater(this.items[conversationId] ? { ...this.items[conversationId] } : undefined);
    if (!next) {
      return undefined;
    }
    this.items[conversationId] = { ...next };
    await this.persist();
    return { ...next };
  }

  private persist(): Promise<void> {
    const payload: MetadataFileSchema = {
      version: 1,
      items: this.items,
    };
    const serialized = JSON.stringify(payload, null, 2);

    this.writeChain = this.writeChain
      .then(async () => {
        const dir = path.dirname(this.filePath);
        await fs.mkdir(dir, { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmpPath, serialized, 'utf8');
        await fs.rename(tmpPath, this.filePath);
      })
      .catch(() => {
        // Keep in-memory state intact if disk write fails transiently.
      });

    return this.writeChain;
  }
}
