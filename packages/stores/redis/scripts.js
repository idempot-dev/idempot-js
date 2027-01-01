/**
 * The Lua scripts of the store. This module is internal. Both scripts take:
 *
 * - KEYS[1]: the name of the record
 * - KEYS[2]: the name of the fingerprint entry
 * - ARGV[1]: the new record, as JSON
 * - ARGV[2]: the key of the request, which the fingerprint entry contains
 * - ARGV[3]: the time to live of both, in seconds
 */

/** Creates the record of a free key. Returns `claimed` or `exists`. */
export const CLAIM_AND_INDEX = `
  if not redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3], 'NX') then
    return 'exists'
  end
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  return 'claimed'
`;

/**
 * Replaces a record. Returns `saved` or `lost`. It also takes:
 *
 * - ARGV[4]: the JSON of the record that it replaces
 *
 * A client can send the script again after a lost reply. The second run finds
 * the new record and does not write.
 */
export const COMPLETE_AND_INDEX = `
  local current = redis.call('GET', KEYS[1])
  if current == ARGV[1] then
    return 'saved'
  end
  if current ~= ARGV[4] then
    return 'lost'
  end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
  local indexed = redis.call('GET', KEYS[2])
  if not indexed or indexed == ARGV[2] then
    redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  end
  return 'saved'
`;
