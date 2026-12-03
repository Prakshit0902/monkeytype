-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- KEYS[4]: room:<roomId>:submissions
-- ARGV[1]: expectedRoundId (optional; empty matches any active countdown)
-- ARGV[2]: nowMs
-- ARGV[3]: emptyRoomTtlSeconds
-- ARGV[4]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]
local submissions_key = KEYS[4]

local expected_round_id = ARGV[1]
local now_ms = ARGV[2]
local empty_ttl = tonumber(ARGV[3])
local active_ttl = tonumber(ARGV[4])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND', 0, '', 0}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'countdown' then
  return {0, 'INVALID_STATE', 0, '', redis.call('HLEN', participants_key)}
end

local round_id = redis.call('HGET', meta_key, 'roundId') or ''
if expected_round_id ~= '' and round_id ~= expected_round_id then
  return {0, 'ROUND_MISMATCH', 0, '', redis.call('HLEN', participants_key)}
end

redis.call(
  'HSET',
  meta_key,
  'state', 'idle',
  'roundId', '',
  'roundSeed', '',
  'quoteId', '',
  'roundStartTime', '0',
  'endTime', '0',
  'starterCount', '0',
  'updatedAt', now_ms
)
redis.call('DEL', submissions_key)

local raw_entries = redis.call('HGETALL', participants_key)
for i = 1, #raw_entries, 2 do
  local p_uid = raw_entries[i]
  local p_data = cjson.decode(raw_entries[i + 1])
  p_data.ready = false
  p_data.status = 'joined'
  redis.call('HSET', participants_key, p_uid, cjson.encode(p_data))
end

local remaining = redis.call('HLEN', participants_key)
local host_uid = redis.call('HGET', meta_key, 'hostUid') or ''
local code = redis.call('HGET', meta_key, 'code') or ''
local host_changed = 0
local new_host_uid = host_uid

if remaining == 0 then
  if host_uid ~= '' then
    redis.call('HSET', meta_key, 'hostUid', '')
    new_host_uid = ''
    host_changed = 1
  end
  redis.call('EXPIRE', meta_key, empty_ttl)
  if code ~= '' then
    redis.call('EXPIRE', 'roomcode:' .. code, empty_ttl)
  end
else
  if host_uid == '' or not redis.call('HGET', participants_key, host_uid) then
    local earliest = redis.call('ZRANGE', order_key, 0, 0)
    new_host_uid = earliest[1] or ''
    redis.call('HSET', meta_key, 'hostUid', new_host_uid)
    host_changed = 1
  end
  redis.call('EXPIRE', meta_key, active_ttl)
  redis.call('EXPIRE', participants_key, active_ttl)
  redis.call('EXPIRE', order_key, active_ttl)
  if code ~= '' then
    redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
  end
end

return {1, 'OK', host_changed, new_host_uid, remaining}
