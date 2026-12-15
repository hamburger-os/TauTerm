// Window probe used by `verify-installed-package.mjs macos`.
//
// Lists on-screen CoreGraphics windows owned by the given application name and prints JSON. It
// records only the owner name, layer and bounds (never window titles or screen contents), which
// do not require Screen Recording permission. When the runner has no WindowServer session the
// probe reports `windowServerAvailable: false`; the verifier records that as unavailable evidence
// instead of claiming a window was observed.
//
// Build/run: swiftc -O scripts/lib/macos-window-probe.swift -o window-probe && ./window-probe TauTerm

import CoreGraphics
import Foundation

let owner = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "TauTerm"
let display = CGMainDisplayID()

guard let windowList = CGWindowListCopyWindowInfo(
    [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
) as? [[String: Any]] else {
    let failure: [String: Any] = [
        "windowServerAvailable": false,
        "displayId": Int(display),
        "owner": owner,
        "error": "CGWindowListCopyWindowInfo returned no window list",
        "windows": [],
    ]
    let data = try JSONSerialization.data(withJSONObject: failure, options: [])
    print(String(data: data, encoding: .utf8) ?? "{}")
    exit(3)
}

var windows: [[String: Any]] = []
for window in windowList {
    let windowOwner = window[kCGWindowOwnerName as String] as? String ?? ""
    if windowOwner != owner { continue }
    let layer = window[kCGWindowLayer as String] as? Int ?? -1
    let bounds = window[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let width = (bounds["Width"] as? NSNumber)?.doubleValue ?? 0
    let height = (bounds["Height"] as? NSNumber)?.doubleValue ?? 0
    let x = (bounds["X"] as? NSNumber)?.doubleValue ?? 0
    let y = (bounds["Y"] as? NSNumber)?.doubleValue ?? 0
    windows.append([
        "owner": windowOwner,
        "layer": layer,
        "x": x,
        "y": y,
        "width": width,
        "height": height,
        "onscreen": true,
    ])
}

let result: [String: Any] = [
    "windowServerAvailable": display != 0,
    "displayId": Int(display),
    "owner": owner,
    "windows": windows,
]
let data = try JSONSerialization.data(withJSONObject: result, options: [])
print(String(data: data, encoding: .utf8) ?? "{}")
exit(0)
