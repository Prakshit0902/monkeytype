-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- ARGV[1]: uid
-- ARGV[2]: ready ("1" or "0")
-- ARGV[3]: nowMs
-- ARGV[4]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]

local uid = ARGV[1]
local ready_arg = ARGV[2]
local now_ms = ARGV[3]
local active_ttl = tonumber(ARGV[4])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND', 0}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'idle' then
  return {0, 'INVALID_STATE', 0}
end

local p_json = redis.call('HGET', participants_key, uid)
if not p_json then
  return {0, 'NOT_IN_ROOM', 0}
end

local participant = cjson.decode(p_json)
local is_ready = (ready_arg == '1' or ready_arg == 'true')
participant.ready = is_ready
participant.status = is_ready and 'ready' or 'joined'

redis.call('HSET', participants_key, uid, cjson.encode(participant))
redis.call('HSET', meta_key, 'updatedAt', now_ms)

redis.call('EXPIRE', meta_key, active_ttl)
redis.call('EXPIRE', participants_key, active_ttl)
redis.call('EXPIRE', order_key, active_ttl)
redis.call('EXPIRE', 'user:' .. uid .. ':activeRoom', active_ttl)

local code = redis.call('HGET', meta_key, 'code')
if code and code ~= '' then
  redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
end

local room_id = redis.call('HGET', meta_key, 'roomId')
if room_id and room_id ~= '' then
  local event_json = cjson.encode({
    type = 'participant-ready',
    uid = uid,
    ready = is_ready
  })
  redis.call('PUBLISH', 'room:events:' .. room_id, event_json)
end

return {1, 'OK', is_ready and 1 or 0}
