-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- ARGV[1]: expectedRoundId
-- ARGV[2]: nowMs
-- ARGV[3]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]

local expected_round_id = ARGV[1]
local now_ms = ARGV[2]
local active_ttl = tonumber(ARGV[3])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND'}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'countdown' then
  return {0, 'INVALID_STATE'}
end

local round_id = redis.call('HGET', meta_key, 'roundId') or ''
if round_id ~= expected_round_id then
  return {0, 'ROUND_MISMATCH'}
end

local count = redis.call('HLEN', participants_key)
if count < 2 then
  return {0, 'NOT_ENOUGH_PLAYERS'}
end

redis.call('HSET', meta_key, 'state', 'competing', 'updatedAt', now_ms)
redis.call('EXPIRE', meta_key, active_ttl)
redis.call('EXPIRE', participants_key, active_ttl)
redis.call('EXPIRE', order_key, active_ttl)

local code = redis.call('HGET', meta_key, 'code')
if code and code ~= '' then
  redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
end

return {1, 'OK'}
