-- Serial or TCP loopback. The peer should send data without echoing replies.
on_data("", function(bytes)
    send("[ECHO] " .. bytes)
end)
