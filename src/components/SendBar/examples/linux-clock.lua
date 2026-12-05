-- Select an idle Linux POSIX shell (for example, an SSH terminal).
-- First run compares the clocks. To set time on a test device, copy this
-- example and enable APPLY. The current user must be allowed to set time.
-- Set OFFLINE_DEVICE only after verifying no time service is running.
local APPLY = false
local OFFLINE_DEVICE = false

local prefix = string.format("__TAUTERM_CLOCK_%d_%08x_", _time_ms(), math.random(0, 0xffffffff))
local sequence = 0
local pending
local unsubscribe

local function finish(message)
    pending = nil
    unregister_timer("clock_deadline")
    unsubscribe()
    log(message)
end

-- Tag each reply and put it on its own line. Shell echo, prompts and old
-- replies cannot satisfy the pending request, even when packets split a line.
local function request(command, on_reply, on_timeout)
    sequence = sequence + 1
    local marker = prefix .. sequence
    pending = { marker = marker, on_reply = on_reply }
    register_timeout("clock_deadline", 4000, function() finish(on_timeout) end)
    local shell_line = command:gsub("%s*\n%s*", " ")
    send_text("(" .. shell_line .. "; printf '\\n%s %s\\n' '" .. marker .. "' \"$value\")\r")
end

unsubscribe = on_line(function(line)
    local marker, value = line:match("^([%w_]+) ([%w_%-]+)$")
    if not pending or marker ~= pending.marker then return end
    local reply = pending.on_reply
    pending = nil
    unregister_timer("clock_deadline")
    reply(value)
end)

local function measure(label, on_sample, on_failure)
    local started = _monotonic_ms()
    local host_ms = _time_ms()
    request("value=$(LC_ALL=C date -u +%s) || value=error", function(value)
        local device_s = value:match("^%-?%d+$") and tonumber(value)
        if not device_s then
            finish(on_failure .. " (date -u +%s failed)")
            return
        end
        local rtt = _monotonic_ms() - started
        if math.abs(_time_ms() - host_ms - rtt) > 500 then
            finish(on_failure .. " (computer clock changed during sampling)")
            return
        end
        local midpoint = host_ms + rtt / 2
        local offset = device_s * 1000.0 - midpoint
        log(string.format("%s: computer %.3f, device %s (Unix seconds), device minus computer %+.0f ms, RTT %.0f ms", label, midpoint / 1000, value, offset, rtt))
        -- The device reports whole seconds, plus the measurement has network delay.
        on_sample(offset, 1000 + rtt / 2)
    end, on_failure .. " (no shell reply)")
end

local time_service = [[if command -v pidof >/dev/null 2>&1 &&
    pidof chronyd ntpd systemd-timesyncd openntpd >/dev/null 2>&1; then value=active;
    else case "$(timedatectl show --property=NTP --value 2>/dev/null)" in
    yes) value=active;; no) value=inactive;; *) value=unknown;; esac; fi]]

local function set_clock()
    local epoch = math.floor(_time_ms() / 1000)
    -- Probe the date applet's input format read-only before calling date -s.
    local command = string.format([[epoch=%d;
        if [ "$(LC_ALL=C date -u -d "@$epoch" +%%s 2>/dev/null)" = "$epoch" ]; then
            if result=$(LC_ALL=C date -u -s "@$epoch" +%%s 2>&1) && [ "$result" = "$epoch" ]; then
                value=written; else printf '%%s\n' "$result" >&2; value=rejected; fi;
        else value=unsupported; fi]], epoch)
    request(command, function(value)
        if value == "unsupported" then
            finish("Clock unchanged: the device date applet does not accept Unix time input.")
        elseif value == "rejected" then
            finish("Device rejected the clock change. Check permissions and terminal output.")
        elseif value == "written" then
            measure("Readback", function(offset, tolerance)
                if math.abs(offset) <= tolerance then
                    finish("Clock synchronized within the sample tolerance.")
                else
                    finish("Clock readback still shows an offset beyond the sample tolerance.")
                end
            end, "Clock change unconfirmed: readback failed")
        else
            finish("Clock change unconfirmed: unexpected write result.")
        end
    end, "Clock change unconfirmed: no write result. Compare the clocks again before retrying.")
end

measure("Comparison", function(offset, tolerance)
    if not APPLY then
        finish("Compare only. Copy the example and enable APPLY to set the device clock.")
    elseif math.abs(offset) <= tolerance then
        finish("Clock already within the sample tolerance.")
    else
        request(time_service, function(value)
            if value == "inactive" or (value == "unknown" and OFFLINE_DEVICE) then
                set_clock()
            elseif value == "active" then
                finish("Clock unchanged: a network time service is active.")
            else
                finish("Clock unchanged: verify this is an offline device without a time service before enabling OFFLINE_DEVICE.")
            end
        end, "Clock unchanged: no reply to the time service check.")
    end
end, "Comparison failed")
