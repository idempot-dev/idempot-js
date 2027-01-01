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
 * Replaces the record of a claim. Returns `saved` or `lost`. It also takes:
 *
 * - ARGV[4]: the expiry time of the claim
 * - ARGV[5]: the expiry time of the new record
 *
 * A client can send the script again after a lost reply. The second run finds
 * the expiry time of the first run and does not write.
 */
export const COMPLETE_AND_INDEX = `
  local current = redis.call('GET', KEYS[1])
  if not current then
    return 'lost'
  end
  local record = cjson.decode(current)
  if record.expiresAt ~= tonumber(ARGV[4]) then
    if record.status == 'complete' and record.expiresAt == tonumber(ARGV[5]) then
      return 'saved'
    end
    return 'lost'
  end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
  local indexed = redis.call('GET', KEYS[2])
  if not indexed or indexed == ARGV[2] then
    redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  end
  return 'saved'
`;
