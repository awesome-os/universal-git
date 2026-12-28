# Sovereign Notebook: `universal-git` (`@awesome-os/universal-git-b8g-server`)

| Field | Value |
| --- | --- |
| **URN** | `urn:b8g:nb:awesome-os/universal-git` |
| **Package** | `@awesome-os/universal-git-b8g-server` |
| **Version** | `0.0.0-t00000001.00000001.00000001.0` |
| **Commit** | `7f72b41` |
| **Node Engine** | `>=22.13` |
| **Companion Script** | [`overview.stealify.ts`](./overview.stealify.ts) |

This notebook is **100% standalone** (zero external imports from `infra`, zero npm dependencies). Run the executable counterpart directly:

```sh
node overview.stealify.ts
```

## 1. `b8g-server` Overview

Zero-dependency Git ↔ `B8P1` CAS ↔ SemVer-Triplet mapping server under [`b8g-server/`](./b8g-server/):

- Nested orgs (GitLab/Google style), issues/labels, notebook previews (`notebook-ingest.mts`), and Git Smart HTTP ref discovery (`server.mts`).
- SQLite metadata index via built-in `node:sqlite` (`db.mts`).
- Content-addressed blob store (`cas-store.mts`, `B8P1`).

## 2. `StoragePort`-Conformant Git Adapter

- [`b8g-server/src/storage-adapter-git.mts`](./b8g-server/src/storage-adapter-git.mts) implements a 1:1 structural match with `awesome-os/infra`'s `StoragePort` (`scheme`, `get`, `put`, `has`, `delete`, `list`).
- Backed by `B8P1` CAS (`cas-store.mts`) and SQLite table `b8g_storage_entries(key, sha256, bytes)`, with an in-memory `Map` fallback when no `db` is supplied.

## 3. Public Exports (`b8g-server/package.json`)

- `.` — `./src/index.mts`
- `./cas-store` — `./src/cas-store.mts`
- `./db` — `./src/db.mts`
- `./server` — `./src/server.mts`
- `./storage-adapter-git` — `./src/storage-adapter-git.mts`

## 4. Verification

```sh
npm --prefix b8g-server test
```

Runs `node --test tests/*.test.mts` (`b8g-server.test.mts`, `storage-adapter-git.test.mts`).
