-- Pair with the PING/PONG simulator. Echoed commands cannot advance the exchange.
local remove
local expect = "PONG"

local function finish(message)
    unregister_timer("deadline")
    remove()
    log(message)
end

local function request(command)
    register_timeout("deadline", 2000, function()
        finish("Timed out waiting for " .. expect)
    end)
    send_text(command .. "\r\n")
end

remove = on_line(function(line)
    if expect == "PONG" and line == "PONG" then
        expect = "DEVICE="
        request("INFO?")
    elseif expect == "DEVICE=" and line:sub(1, #expect) == expect then
        finish(line)
    end
end)

request("PING")
