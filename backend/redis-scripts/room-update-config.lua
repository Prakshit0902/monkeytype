-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- ARGV[1]: uid
-- ARGV[2]: configJson
-- ARGV[3]: nowMs
-- ARGV[4]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]

local uid = ARGV[1]
local config_json = ARGV[2]
local now_ms = ARGV[3]
local active_ttl = tonumber(ARGV[4])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND'}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'idle' then
  return {0, 'INVALID_STATE'}
end

local host_uid = redis.call('HGET', meta_key, 'hostUid') or ''
if host_uid ~= uid then
  return {0, 'NOT_HOST'}
end

if redis.call('HEXISTS', participants_key, uid) == 0 then
  return {0, 'NOT_IN_ROOM'}
end

local new_config = cjson.decode(config_json)
local current_count = redis.call('HLEN', participants_key)
if new_config.maxPlayers and current_count > tonumber(new_config.maxPlayers) then
  return {0, 'INVALID_CONFIG'}
end

redis.call('HSET', meta_key, 'config', config_json, 'updatedAt', now_ms)

local entries = redis.call('HGETALL', participants_key)
for i = 1, #entries, 2 do
  local p_uid = entries[i]
  local p_json = entries[i + 1]
  local participant = cjson.decode(p_json)
  participant.ready = false
  participant.status = 'joined'
  redis.call('HSET', participants_key, p_uid, cjson.encode(participant))
  redis.call('EXPIRE', 'user:' .. p_uid .. ':activeRoom', active_ttl)
end

redis.call('EXPIRE', meta_key, active_ttl)
redis.call('EXPIRE', participants_key, active_ttl)
redis.call('EXPIRE', order_key, active_ttl)

local code = redis.call('HGET', meta_key, 'code')
if code and code ~= '' then
  redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
end

local room_id = redis.call('HGET', meta_key, 'roomId')
if room_id and room_id ~= '' then
  local event_json = '{"type":"config-updated","config":' .. config_json .. ',"resetReady":true}'
  redis.call('PUBLISH', 'room:events:' .. room_id, event_json)
end

return {1, 'OK'}
