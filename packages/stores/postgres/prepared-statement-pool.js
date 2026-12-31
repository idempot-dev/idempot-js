/**
 * The part of the pg.Client API that the pool uses.
 *
 * @typedef {Object} PreparedStatementClient
 * @property {() => any} connect
 * @property {(config: {name: string, text: string, values: any[]}) => Promise<{rows: any[], rowCount?: number}>} query
 * @property {() => Promise<void>} end
 * @property {(event: "error", listener: (error: Error) => void) => any} on
 */

/**
 * @template {PreparedStatementClient} C
 * @typedef {Object} PreparedStatementPoolEntry
 * @property {C} client
 * @property {boolean} ready - false until the client connects, and after an error
 * @property {number} inFlight - number of queries that wait for a result
 */

/**
 * @template {PreparedStatementClient} C
 * @typedef {Object} PreparedStatementPoolOptions
 * @property {() => C} clientFactory - creates one fresh client per slot
 * @property {number} size - number of dedicated clients to hold (0 keeps
 *   the pool empty; every query then reports fallback)
 */

/**
 * A small pool of dedicated clients that keep the store's statements
 * prepared server-side.
 *
 * Named prepared statements live in a single server session, so a
 * connection pool's rotating clients cannot share one: `pool.query` with a
 * statement name fails whenever the next call lands on a client that never
 * prepared it. Owning a few dedicated clients lets every store statement
 * skip statement planning and pool client acquisition on every call.
 *
 * @template {PreparedStatementClient} C
 */
export class PreparedStatementPool {
  /**
   * @type {Array<PreparedStatementPoolEntry<C>>}
   */
  #entries = [];

  /**
   * Round-robin cursor over the ready entries.
   * @type {number}
   */
  #cursor = 0;

  /**
   * Create the clients and start to connect them. `query` returns null until
   * one of them is ready.
   * @param {PreparedStatementPoolOptions<C>} options
   */
  constructor({ clientFactory, size }) {
    for (let slot = 0; slot < size; slot += 1) {
      this.#spawn(clientFactory);
    }
  }

  /**
   * Connect one client asynchronously; it joins the rotation once ready.
   * A failed connect retires the slot silently - the store falls back to
   * its regular pool, so a lost dedicated client never degrades lookup
   * below the unprepared baseline.
   *
   * @param {() => C} clientFactory
   * @returns {void}
   */
  #spawn(clientFactory) {
    const client = clientFactory();
    const entry = { client, ready: false, inFlight: 0 };
    this.#entries.push(entry);
    client.on("error", () => {
      entry.ready = false;
      this.#retire(entry);
    });
    Promise.resolve(client.connect())
      .then(() => {
        entry.ready = true;
      })
      .catch(() => {
        this.#retire(entry);
      });
  }

  /**
   * @param {PreparedStatementPoolEntry<C>} entry
   * @returns {void}
   */
  #retire(entry) {
    this.#entries = this.#entries.filter((candidate) => candidate !== entry);
  }

  /**
   * Run a named statement on the next ready client. pg prepares the
   * statement lazily on its first use per client.
   *
   * @param {{name: string, text: string, values: any[], repeatable?: boolean}} statement -
   *   repeatable if a second run has the same result as one run
   * @returns {Promise<{rows: any[], rowCount?: number} | null>} the query
   *   result, or null when no client is ready or a repeatable statement
   *   failed (caller must fall back to its regular pool)
   * @throws {Error} rethrows each error of a statement that is not repeatable
   */
  async query(statement) {
    const entry = this.#nextReady();
    if (!entry) {
      return null;
    }
    entry.inFlight += 1;
    let result;
    try {
      result = await entry.client.query(statement);
    } catch (error) {
      entry.inFlight -= 1;
      // pg rejects server-class errors with a five-character SQLSTATE in
      // error.code (e.g. the INSERT's 23505) and leaves the client
      // healthy, so duplicate-key contention never shrinks the pool. An
      // SQLSTATE has a digit; the socket error EPIPE does not. Other
      // failures retire the client, and so do the codes that end a session
      // (57P, and 08 from PgBouncer): pg reports the end of the session
      // later, and until then the client would get new claims.
      if (!/^(?=.*\d)(?!57P|08)[0-9A-Z]{5}$/.test(error?.code)) {
        entry.ready = false;
        this.#retire(entry);
        entry.client.end().catch(() => {});
      }
      // Many error codes can mean a lost connection, so the code does not
      // decide if the caller falls back.
      if (!statement.repeatable) {
        throw error;
      }
      return null;
    }
    entry.inFlight -= 1;
    return result;
  }

  /**
   * Prefer an idle client so concurrent queries never stack on one
   * connection (pg deprecates query() on an executing client); fall back
   * to the least busy ready client when all are busy.
   *
   * @returns {PreparedStatementPoolEntry<C> | null}
   */
  #nextReady() {
    const ready = this.#entries.filter((entry) => entry.ready);
    if (ready.length === 0) {
      return null;
    }
    const idle = ready.filter((entry) => entry.inFlight === 0);
    if (idle.length > 0) {
      const entry = idle[this.#cursor % idle.length];
      this.#cursor = (this.#cursor + 1) % idle.length;
      return entry;
    }
    let least = ready[0];
    for (const entry of ready) {
      if (entry.inFlight < least.inFlight) {
        least = entry;
      }
    }
    return least;
  }

  /**
   * Close every dedicated client.
   * @returns {Promise<void>}
   */
  async end() {
    const entries = this.#entries;
    this.#entries = [];
    await Promise.allSettled(entries.map((entry) => entry.client.end()));
  }
}
