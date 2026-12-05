-- Log complete LF/CRLF records without writing to the device.
on_line(function(line)
    local values = regex_find("^TEMP=([-+]?[0-9]+[.]?[0-9]*)$", line)
    if values then
        log(_datetime_iso() .. " TEMP=" .. values[1])
    end
end)
