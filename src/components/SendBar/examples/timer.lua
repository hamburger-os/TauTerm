-- One-shot timer. Completion is reported after the callback returns.
register_timeout("example", 1000, function()
    log("One second elapsed")
end)
