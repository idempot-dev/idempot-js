---
title: Installation - idempot-js
description: Install idempotency middleware for Express, Fastify, Hono, or Bun.serve. Choose from Redis, PostgreSQL, MySQL, SQLite, or Bun SQL storage backends. Supports Node.js and Bun.
---

# Installation

## Requirements

- Node.js 22+ or Bun
- Any package manager (npm, yarn, pnpm)

## Combinations

For each runtime, you can use any framework with any store in its row:

| Runtime | Frameworks                                    | Stores                                        |
| ------- | --------------------------------------------- | --------------------------------------------- |
| Node.js | Express, Fastify, Hono                        | Redis, PostgreSQL, MySQL, SQLite              |
| Bun     | Express, Fastify, Hono, Bun.serve<sup>1</sup> | Redis, PostgreSQL, MySQL, Bun SQL<sup>2</sup> |

<sup>1</sup> `@idempot/bun-handler` wraps the handlers of `Bun.serve`, so it runs only on Bun.

<sup>2</sup> `@idempot/bun-sql-store` supports SQLite, PostgreSQL, and MySQL. For SQLite on Bun, use this store. `@idempot/sqlite-store` does not run on Bun, because [Bun does not support `better-sqlite3`](https://github.com/oven-sh/bun/issues/4290).

### Bun SQL Recommendation

When using Bun with SQL-based stores (PostgreSQL, MySQL, SQLite), we recommend `@idempot/bun-sql-store`. It uses Bun's native SQL implementation, which is significantly faster than library-based alternatives.

## Install

### Framework

Choose one:

```bash
npm install @idempot/express-middleware
npm install @idempot/fastify-middleware
npm install @idempot/hono-middleware
npm install @idempot/bun-handler
```

### Store

Choose one:

```bash
npm install @idempot/redis-store
npm install @idempot/postgres-store
npm install @idempot/mysql-store
npm install @idempot/sqlite-store
npm install @idempot/bun-sql-store
```
