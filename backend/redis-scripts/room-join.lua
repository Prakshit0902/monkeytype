-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- KEYS[4]: user:<uid>:activeRoom
-- ARGV[1]: roomId
-- ARGV[2]: uid
-- ARGV[3]: name
-- ARGV[4]: connectionId
-- ARGV[5]: nowMs
-- ARGV[6]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]
local active_room_key = KEYS[4]

local room_id = ARGV[1]
local uid = ARGV[2]
local name = ARGV[3]
local connection_id = ARGV[4]
local now_ms = tonumber(ARGV[5])
local ttl_seconds = tonumber(ARGV[6])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND'}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'idle' then
  return {0, 'ROOM_ALREADY_STARTED'}
end

local active_room = redis.call('GET', active_room_key)
if active_room and active_room ~= '' and active_room ~= room_id then
  local other_meta_key = 'room:' .. active_room .. ':meta'
  if redis.call('EXISTS', other_meta_key) == 1 then
    return {0, 'ALREADY_IN_ANOTHER_ROOM', active_room}
  end
end

local existing_json = redis.call('HGET', participants_key, uid)
local previous_connection_id = ''
local joined_at = now_ms
local ready = false
local status = 'joined'

if existing_json then
  local existing = cjson.decode(existing_json)
  if existing.connectionId then
    previous_connection_id = existing.connectionId
  end
  if existing.joinedAt then
    joined_at = tonumber(existing.joinedAt)
  end
  if existing.ready ~= nil then
    ready = existing.ready
  end
  if existing.status then
    status = existing.status
  end
else
  local config_json = redis.call('HGET', meta_key, 'config')
  local config = cjson.decode(config_json)
  local max_players = tonumber(config.maxPlayers)
  local current_count = redis.call('HLEN', participants_key)
  if current_count >= max_players then
    return {0, 'ROOM_FULL'}
  end
  redis.call('ZADD', order_key, joined_at, uid)
end

local room_type = redis.call('HGET', meta_key, 'type')
local host_uid = redis.call('HGET', meta_key, 'hostUid')
if room_type == 'private' and (not host_uid or host_uid == '') then
  redis.call('HSET', meta_key, 'hostUid', uid)
end

local participant = {
  uid = uid,
  name = name,
  joinedAt = joined_at,
  ready = ready,
  status = status,
  connectionId = connection_id
}
local encoded_participant = cjson.encode(participant)

redis.call('HSET', participants_key, uid, encoded_participant)
redis.call('SET', active_room_key, room_id, 'EX', ttl_seconds)
redis.call('HSET', meta_key, 'updatedAt', tostring(now_ms))

redis.call('EXPIRE', meta_key, ttl_seconds)
redis.call('EXPIRE', participants_key, ttl_seconds)
redis.call('EXPIRE', order_key, ttl_seconds)

local code = redis.call('HGET', meta_key, 'code')
if code and code ~= '' then
  redis.call('EXPIRE', 'roomcode:' .. code, ttl_seconds)
end

return {1, 'OK', previous_connection_id, encoded_participant}
