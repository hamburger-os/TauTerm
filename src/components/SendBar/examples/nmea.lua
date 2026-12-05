-- Passive NMEA listener. Log valid sentence types and report invalid checksums.
on_line(function(line)
    local payload, expected = line:match("^%$([^*]+)%*(%x%x)$")
    if not payload then return end
    local checksum = 0
    for index = 1, #payload do
        checksum = checksum ~ payload:byte(index)
    end
    if checksum ~= tonumber(expected, 16) then
        log("NMEA checksum mismatch")
        return
    end
    local sentence = payload:match("^([^,]+)")
    log("NMEA " .. sentence)
end)
