//! `tauterm-setupc.exe`: bounded, argument-whitelisted com0com `setupc.exe` runner.
//!
//! Invoked only by `src-tauri/windows/hooks.nsh` through `nsExec::ExecToStack`; see
//! `tauterm_lib::setupc_runner` for the contract and exit codes.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(tauterm_lib::setupc_runner::run_cli(&args));
}
