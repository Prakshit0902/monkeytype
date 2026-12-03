-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- KEYS[4]: user:<uid>:activeRoom
-- KEYS[5]: room:<roomId>:submissions
-- ARGV[1]: roomId
-- ARGV[2]: uid
-- ARGV[3]: connectionId (empty string to force leave regardless of socket)
-- ARGV[4]: nowMs
-- ARGV[5]: emptyRoomTtlSeconds
-- ARGV[6]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]
local active_room_key = KEYS[4]
local submissions_key = KEYS[5]

local room_id = ARGV[1]
local uid = ARGV[2]
local connection_id = ARGV[3]
local now_ms = ARGV[4]
local empty_ttl = tonumber(ARGV[5])
local active_ttl = tonumber(ARGV[6])

if redis.call('EXISTS', meta_key) == 0 then
  if redis.call('GET', active_room_key) == room_id then
    redis.call('DEL', active_room_key)
  end
  return {0, 'ROOM_NOT_FOUND', 0, '', 0, 0, 0}
end

local existing_json = redis.call('HGET', participants_key, uid)
if not existing_json then
  return {0, 'NOT_IN_ROOM', 0, '', redis.call('HLEN', participants_key), 0, 0}
end

local existing = cjson.decode(existing_json)
if connection_id ~= '' and existing.connectionId ~= connection_id then
  return {0, 'STALE_CONNECTION', 0, '', redis.call('HLEN', participants_key), 0, 0}
end

redis.call('HDEL', participants_key, uid)
redis.call('ZREM', order_key, uid)

if redis.call('GET', active_room_key) == room_id then
  redis.call('DEL', active_room_key)
end

local state = redis.call('HGET', meta_key, 'state')
local host_uid = redis.call('HGET', meta_key, 'hostUid') or ''
local code = redis.call('HGET', meta_key, 'code') or ''
local remaining = redis.call('HLEN', participants_key)

local host_changed = 0
local new_host_uid = host_uid
local countdown_aborted = 0
local marked_dnf = 0

if state == 'idle' then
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
    if host_uid == uid or host_uid == '' then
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
elseif state == 'countdown' then
  if remaining < 2 then
    countdown_aborted = 1
    redis.call(
      'HSET',
      meta_key,
      'state', 'idle',
      'roundId', '',
      'roundSeed', '',
      'quoteId', '',
      'roundStartTime', '0',
      'endTime', '0',
      'starterCount', '0'
    )
    redis.call('DEL', submissions_key)

    local raw_entries = redis.call('HGETALL', participants_key)
    for i = 1, #raw_entries, 2 do
      local p_uid = raw_entries[i]
      local p_data = cjson.decode(raw_entries[i + 1])
      p_data.ready = false
      p_data.status = 'joined'
      redis.call('HSET', participants_key, p_uid, cjson.encode(p_data))
      redis.call('EXPIRE', 'user:' .. p_uid .. ':activeRoom', active_ttl)
    end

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
      if host_uid == uid or host_uid == '' then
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
  else
    if host_uid == uid or host_uid == '' then
      local earliest = redis.call('ZRANGE', order_key, 0, 0)
      new_host_uid = earliest[1] or ''
      redis.call('HSET', meta_key, 'hostUid', new_host_uid)
      host_changed = 1
    end
    redis.call('HSET', meta_key, 'starterCount', tostring(remaining))
    redis.call('EXPIRE', meta_key, active_ttl)
    redis.call('EXPIRE', participants_key, active_ttl)
    redis.call('EXPIRE', order_key, active_ttl)
    if code ~= '' then
      redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
    end
  end
elseif state == 'competing' then
  -- Defer host transfer until round finalization; record DNF in :submissions
  local existing_sub = redis.call('HGET', submissions_key, uid)
  if not existing_sub then
    local dnf_entry = cjson.encode({
      uid = uid,
      name = existing.name or '',
      rank = cjson.null,
      status = 'dnf',
      wpm = cjson.null,
      rawWpm = cjson.null,
      acc = cjson.null,
      consistency = cjson.null,
      keyConsistency = cjson.null,
      charStats = cjson.null,
      testDuration = cjson.null,
      finishedAt = cjson.null
    })
    redis.call('HSET', submissions_key, uid, dnf_entry)
    marked_dnf = 1
  end
  redis.call('EXPIRE', meta_key, active_ttl)
  redis.call('EXPIRE', submissions_key, active_ttl)
  redis.call('EXPIRE', order_key, active_ttl)
  if remaining > 0 then
    redis.call('EXPIRE', participants_key, active_ttl)
  end
  if code ~= '' then
    redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
  end
end

redis.call('HSET', meta_key, 'updatedAt', now_ms)

return {1, 'OK', host_changed, new_host_uid, remaining, countdown_aborted, marked_dnf}
