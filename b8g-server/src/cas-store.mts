/**
 * @file b8g-server/src/cas-store.mts
 * @description Content-addressed B8P storage layer mapping raw Git objects
 * (blobs, trees, commits, tags, notebooks) into deterministic `B8P1`-framed
 * CAS blobs addressed by SHA-256 (with optional legacy SHA-1 Git ID link).
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** ASCII magic "B8P1" framing every stored CAS payload. */
export const B8P_MAGIC = new Uint8Array([0x42, 0x38, 0x50, 0x31]);

export type B8pObjectKind = 'blob' | 'tree' | 'commit' | 'tag' | 'notebook' | 'artifact';

export interface B8pObjectRecord {
  readonly b8pHash: string; // 64-hex SHA-256 of raw payload
  readonly gitOid: string; // Git SHA-1 (40-hex) or SHA-256 (64-hex)
  readonly kind: B8pObjectKind;
  readonly byteLength: number;
  readonly frameBytes: Uint8Array;
}

export interface B8pCasStore {
  put(payload: Uint8Array | string, kind: B8pObjectKind, gitOid?: string): B8pObjectRecord;
  get(b8pHash: string): { kind: B8pObjectKind; payload: Uint8Array } | null;
  has(b8pHash: string): boolean;
  count(): number;
  listHashes(): string[];
}

const KIND_CODE: Record<B8pObjectKind, number> = {
  blob: 1,
  tree: 2,
  commit: 3,
  tag: 4,
  notebook: 5,
  artifact: 6,
};

const CODE_KIND: Record<number, B8pObjectKind> = {
  1: 'blob',
  2: 'tree',
  3: 'commit',
  4: 'tag',
  5: 'notebook',
  6: 'artifact',
};

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === 'string' ? new TextEncoder().encode(input) : input;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function gitSha1Hex(kind: B8pObjectKind, bytes: Uint8Array): string {
  const gitType = kind === 'notebook' || kind === 'artifact' ? 'blob' : kind;
  const header = new TextEncoder().encode(`${gitType} ${bytes.byteLength}\0`);
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

/**
 * Encodes a payload into a minimal B8P1 frame:
 *   [0..3] magic "B8P1"
 *   [4]    version = 1
 *   [5]    kind code (1..6)
 *   [6..7] reserved = 0
 *   [8..11] uint32le payload byte length
 *   [12..] raw payload bytes
 */
export function encodeB8pFrame(kind: B8pObjectKind, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(12 + payload.byteLength);
  frame.set(B8P_MAGIC, 0);
  frame[4] = 1;
  frame[5] = KIND_CODE[kind];
  const view = new DataView(frame.buffer);
  view.setUint32(8, payload.byteLength, true);
  frame.set(payload, 12);
  return frame;
}

export function decodeB8pFrame(frame: Uint8Array): { kind: B8pObjectKind; payload: Uint8Array } {
  if (frame.byteLength < 12) throw new Error('Invalid B8P frame: too short.');
  for (let i = 0; i < 4; i += 1) {
    if (frame[i] !== B8P_MAGIC[i]) throw new Error('Invalid B8P frame magic.');
  }
  const kind = CODE_KIND[frame[5]];
  if (!kind) throw new Error(`Unknown B8P kind code: ${frame[5]}`);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const len = view.getUint32(8, true);
  if (12 + len !== frame.byteLength) {
    throw new Error(`Invalid B8P frame length: expected ${len}, got ${frame.byteLength - 12}`);
  }
  return { kind, payload: frame.slice(12) };
}

/**
 * Creates a B8P CAS store. If `rootDir` is omitted, stores frames in memory.
 */
export function createB8pCasStore(rootDir?: string): B8pCasStore {
  const mem = new Map<string, Uint8Array>();

  const objectPath = (hash: string): string =>
    join(rootDir!, hash.slice(0, 2), `${hash}.b8p`);

  function put(input: Uint8Array | string, kind: B8pObjectKind, explicitGitOid?: string): B8pObjectRecord {
    const payload = toBytes(input);
    const b8pHash = sha256Hex(payload);
    const gitOid = explicitGitOid ?? gitSha1Hex(kind, payload);
    const frameBytes = encodeB8pFrame(kind, payload);

    if (rootDir) {
      const target = objectPath(b8pHash);
      if (!existsSync(target)) {
        mkdirSync(join(rootDir, b8pHash.slice(0, 2)), { recursive: true });
        writeFileSync(target, frameBytes);
      }
    } else {
      if (!mem.has(b8pHash)) mem.set(b8pHash, frameBytes);
    }

    return { b8pHash, gitOid, kind, byteLength: payload.byteLength, frameBytes };
  }

  function get(b8pHash: string): { kind: B8pObjectKind; payload: Uint8Array } | null {
    if (rootDir) {
      const target = objectPath(b8pHash);
      if (!existsSync(target)) return null;
      return decodeB8pFrame(new Uint8Array(readFileSync(target)));
    }
    const frame = mem.get(b8pHash);
    return frame ? decodeB8pFrame(frame) : null;
  }

  function has(b8pHash: string): boolean {
    return rootDir ? existsSync(objectPath(b8pHash)) : mem.has(b8pHash);
  }

  function listHashes(): string[] {
    if (!rootDir) return Array.from(mem.keys()).sort();
    if (!existsSync(rootDir)) return [];
    const out: string[] = [];
    for (const bucket of readdirSync(rootDir)) {
      if (bucket.length !== 2) continue;
      for (const file of readdirSync(join(rootDir, bucket))) {
        if (file.endsWith('.b8p')) out.push(file.slice(0, -4));
      }
    }
    return out.sort();
  }

  return {
    put,
    get,
    has,
    count: () => listHashes().length,
    listHashes,
  };
}
