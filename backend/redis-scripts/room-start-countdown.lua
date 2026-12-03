-- KEYS[1]: room:<roomId>:meta
-- KEYS[2]: room:<roomId>:participants
-- KEYS[3]: room:<roomId>:order
-- KEYS[4]: room:<roomId>:submissions
-- ARGV[1]: uid
-- ARGV[2]: roundId
-- ARGV[3]: roundSeed
-- ARGV[4]: nowMs
-- ARGV[5]: countdownMs
-- ARGV[6]: submitGraceMs
-- ARGV[7]: maxWordsRoundSeconds
-- ARGV[8]: activeRoomTtlSeconds

local meta_key = KEYS[1]
local participants_key = KEYS[2]
local order_key = KEYS[3]
local submissions_key = KEYS[4]

local uid = ARGV[1]
local round_id = ARGV[2]
local round_seed = ARGV[3]
local now_ms = ARGV[4]
local now_num = tonumber(now_ms)
local countdown_ms = tonumber(ARGV[5])
local submit_grace_ms = tonumber(ARGV[6])
local max_words_round_seconds = tonumber(ARGV[7])
local active_ttl = tonumber(ARGV[8])

if redis.call('EXISTS', meta_key) == 0 then
  return {0, 'ROOM_NOT_FOUND', 0}
end

local state = redis.call('HGET', meta_key, 'state')
if state ~= 'idle' then
  return {0, 'INVALID_STATE', 0}
end

if not redis.call('HGET', participants_key, uid) then
  return {0, 'NOT_IN_ROOM', 0}
end

local host_uid = redis.call('HGET', meta_key, 'hostUid') or ''
if host_uid ~= uid then
  return {0, 'NOT_HOST', 0}
end

local count = redis.call('HLEN', participants_key)
if count < 2 then
  return {0, 'NOT_ENOUGH_PLAYERS', count}
end

local config_json = redis.call('HGET', meta_key, 'config')
if not config_json or config_json == '' then
  return {0, 'INVALID_CONFIG', count}
end

local config = cjson.decode(config_json)

local raw_entries = redis.call('HGETALL', participants_key)
local updated = {}
for i = 1, #raw_entries, 2 do
  local p_uid = raw_entries[i]
  local p_data = cjson.decode(raw_entries[i + 1])
  if not p_data.ready then
    return {0, 'PLAYERS_NOT_READY', count}
  end
  p_data.status = 'competing'
  table.insert(updated, p_uid)
  table.insert(updated, cjson.encode(p_data))
end

local quote_id = ''
if config.mode == 'quote' and config.mode2 and string.match(tostring(config.mode2), '^%d+$') then
  quote_id = tostring(config.mode2)
end

local duration_ms = max_words_round_seconds * 1000
local is_timed = false
if config.mode == 'time' and config.mode2 and string.match(tostring(config.mode2), '^%d+$') then
  duration_ms = tonumber(config.mode2) * 1000
  is_timed = true
elseif config.mode == 'custom' and config.customText and config.customText.limit and config.customText.limit.mode == 'time' and config.customText.limit.value then
  duration_ms = tonumber(config.customText.limit.value) * 1000
  is_timed = true
end

local round_start_time = now_num + countdown_ms
local end_time = is_timed and (round_start_time + duration_ms + submit_grace_ms) or (round_start_time + duration_ms)

local round_start_str = string.format('%.0f', round_start_time)
local end_time_str = string.format('%.0f', end_time)
local duration_ms_str = string.format('%.0f', duration_ms)

redis.call('DEL', submissions_key)

for i = 1, #updated, 2 do
  local p_uid = updated[i]
  redis.call('HSET', participants_key, p_uid, updated[i + 1])
  redis.call('EXPIRE', 'user:' .. p_uid .. ':activeRoom', active_ttl)
end

redis.call(
  'HSET',
  meta_key,
  'state', 'countdown',
  'roundId', round_id,
  'roundSeed', round_seed,
  'quoteId', quote_id,
  'roundStartTime', round_start_str,
  'endTime', end_time_str,
  'starterCount', tostring(count),
  'updatedAt', now_ms
)

redis.call('EXPIRE', meta_key, active_ttl)
redis.call('EXPIRE', participants_key, active_ttl)
redis.call('EXPIRE', order_key, active_ttl)

local code = redis.call('HGET', meta_key, 'code')
if code and code ~= '' then
  redis.call('EXPIRE', 'roomcode:' .. code, active_ttl)
end

return {1, 'OK', count, config_json, quote_id, round_start_str, end_time_str, duration_ms_str}
