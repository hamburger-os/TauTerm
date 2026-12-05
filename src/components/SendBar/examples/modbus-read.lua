-- Read holding registers 0 and 1 once, from unit 1 on a dedicated serial link.
-- For live polling and other functions use the Modbus session.
local request = string.char(0x01, 0x03, 0, 0, 0, 2, 0xC4, 0x0B)
local handler
local pending, done = "", false

local function crc16(data)
    local crc = 0xFFFF
    for index = 1, #data do
        crc = crc ~ data:byte(index)
        for _ = 1, 8 do
            crc = (crc >> 1) ~ ((crc & 1) ~= 0 and 0xA001 or 0)
        end
    end
    return crc
end

local function finish(message)
    done = true
    unregister_timer("response")
    unregister_data(handler)
    log(message)
end

handler = on_data("", function(bytes)
    if done then return end
    if #pending + #bytes > 256 then
        finish("Unexpected response length")
        return
    end
    pending = pending .. bytes
    if #pending < 3 then return end
    local unit, func, count = pending:byte(1, 3)
    if unit ~= 1 or (func ~= 3 and func ~= 0x83) then
        finish("Unexpected unit or function")
        return
    end
    if func == 3 and count ~= 4 then
        finish("Unexpected register count")
        return
    end
    local size = func == 3 and 9 or 5
    if #pending < size then return end
    local frame = pending:sub(1, size)
    if crc16(frame) ~= 0 then
        finish("Invalid CRC")
    elseif func == 0x83 then
        finish("Modbus exception " .. count)
    else
        local a, b, c, d = frame:byte(4, 7)
        finish(string.format("r0=%d r1=%d", a * 256 + b, c * 256 + d))
    end
end)

register_timeout("response", 1500, function() finish("Response timed out") end)
send(request)
