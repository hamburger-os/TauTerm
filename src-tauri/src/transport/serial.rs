use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use windows_sys::Win32::Devices::Communication::{SetCommTimeouts, COMMTIMEOUTS};

use crate::transport::error::{TransportError, TransportErrorKind};
use crate::transport::stream::{
    BlockingByteStream, ReadStatus, TransportControlRequest, TransportControlResponse,
};
use ts_rs::TS;

const SERIAL_READ_TIMEOUT: Duration = Duration::from_millis(50);
const SERIAL_BREAK_MIN_MS: u64 = 10;
const SERIAL_BREAK_MAX_MS: u64 = 2_000;
const SERIAL_BREAK_DEFAULT_MS: u64 = 250;
/// Target wire time of one serial write/flush slice. A timed BREAK deadline is refreshed before
/// and after every slice, so a long write cannot keep an expired BREAK asserted until the whole
/// message has drained.
const SERIAL_WRITE_SLICE_TARGET_MS: u64 = 10;
const SERIAL_WRITE_SLICE_MAX_BYTES: usize = 4096;
#[cfg(windows)]
const SERIAL_WRITE_TIMEOUT_MARGIN_MS: u32 = 100;
#[cfg(windows)]
const SERIAL_WRITE_WIRE_TIME_FACTOR: u64 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SerialParity {
    None,
    Even,
    Odd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SerialStopBits {
    #[serde(rename = "1")]
    One,
    #[serde(rename = "2")]
    Two,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SerialFlowControl {
    None,
    RtsCts,
    XonXoff,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialTransportConfig {
    pub baud_rate: u32,
    pub data_bits: u8,
    pub parity: SerialParity,
    pub stop_bits: SerialStopBits,
    pub flow_control: SerialFlowControl,
}

impl Default for SerialTransportConfig {
    fn default() -> Self {
        Self {
            baud_rate: default_baud_rate(),
            data_bits: default_data_bits(),
            parity: default_parity(),
            stop_bits: default_stop_bits(),
            flow_control: default_flow_control(),
        }
    }
}

fn default_baud_rate() -> u32 {
    115_200
}
fn default_data_bits() -> u8 {
    8
}
fn default_parity() -> SerialParity {
    SerialParity::None
}
fn default_stop_bits() -> SerialStopBits {
    SerialStopBits::One
}
fn default_flow_control() -> SerialFlowControl {
    SerialFlowControl::None
}

pub fn open_serial(
    endpoint: &str,
    config: &SerialTransportConfig,
) -> Result<SerialDriver, TransportError> {
    validate_config(config)?;
    let data_bits = match config.data_bits {
        5 => serialport::DataBits::Five,
        6 => serialport::DataBits::Six,
        7 => serialport::DataBits::Seven,
        8 => serialport::DataBits::Eight,
        _ => unreachable!("validated"),
    };
    let parity = match config.parity {
        SerialParity::None => serialport::Parity::None,
        SerialParity::Even => serialport::Parity::Even,
        SerialParity::Odd => serialport::Parity::Odd,
    };
    let stop_bits = match config.stop_bits {
        SerialStopBits::One => serialport::StopBits::One,
        SerialStopBits::Two => serialport::StopBits::Two,
    };
    let flow_control = match config.flow_control {
        SerialFlowControl::None => serialport::FlowControl::None,
        SerialFlowControl::RtsCts => serialport::FlowControl::Hardware,
        SerialFlowControl::XonXoff => serialport::FlowControl::Software,
    };

    let builder = serialport::new(endpoint, config.baud_rate)
        .data_bits(data_bits)
        .parity(parity)
        .stop_bits(stop_bits)
        .flow_control(flow_control)
        .timeout(SERIAL_READ_TIMEOUT);

    #[cfg(windows)]
    let port: Box<dyn serialport::SerialPort> = {
        let native = builder.open_native().map_err(map_open_error)?;
        configure_windows_timeouts(&native, config)?;
        Box::new(native)
    };

    #[cfg(unix)]
    let port: Box<dyn serialport::SerialPort> = builder.open().map_err(map_open_error)?;

    #[cfg(not(any(unix, windows)))]
    let port: Box<dyn serialport::SerialPort> = builder.open().map_err(map_open_error)?;

    // Never purge immediately after open: startup/boot bytes are valid input.
    Ok(SerialDriver {
        port,
        flow_control: config.flow_control,
        break_state: SerialBreakState::default(),
        write_slice_bytes: serial_write_slice_bytes(config),
        flush_pending: false,
    })
}

fn map_open_error(error: serialport::Error) -> TransportError {
    let kind = match error.kind() {
        serialport::ErrorKind::NoDevice => TransportErrorKind::DeviceNotFound,
        serialport::ErrorKind::InvalidInput => TransportErrorKind::InvalidConfiguration,
        serialport::ErrorKind::Unknown => TransportErrorKind::Connect,
        serialport::ErrorKind::Io(io_kind) => match io_kind {
            std::io::ErrorKind::PermissionDenied => TransportErrorKind::PermissionDenied,
            std::io::ErrorKind::NotFound => TransportErrorKind::DeviceNotFound,
            std::io::ErrorKind::TimedOut => TransportErrorKind::Timeout,
            std::io::ErrorKind::WouldBlock => TransportErrorKind::DeviceBusy,
            std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe => {
                TransportErrorKind::ConnectionReset
            }
            _ => TransportErrorKind::Connect,
        },
    };
    TransportError::new(kind, "serial_open", error.to_string())
}

fn validate_config(config: &SerialTransportConfig) -> Result<(), TransportError> {
    if matches!(config.data_bits, 5..=8) && config.baud_rate > 0 {
        Ok(())
    } else {
        Err(TransportError::new(
            TransportErrorKind::InvalidConfiguration,
            "serial_config",
            "invalid serial transport configuration",
        ))
    }
}

fn serial_frame_bits(config: &SerialTransportConfig) -> u64 {
    let parity_bits = u64::from(config.parity != SerialParity::None);
    let stop_bits = match config.stop_bits {
        SerialStopBits::One => 1,
        SerialStopBits::Two => 2,
    };
    1 + u64::from(config.data_bits) + parity_bits + stop_bits
}

/// Bytes one write/flush slice may carry so its wire time stays near the target. The deadline is
/// only refreshed between slices, so this bounds how long an expired timed BREAK can remain
/// asserted while the actor is inside a slow write or flush.
fn serial_write_slice_bytes(config: &SerialTransportConfig) -> usize {
    let frame_bits = serial_frame_bits(config).max(1);
    let baud = u64::from(config.baud_rate.max(1));
    let bytes = baud
        .saturating_mul(SERIAL_WRITE_SLICE_TARGET_MS)
        .checked_div(frame_bits.saturating_mul(1000))
        .unwrap_or(0);
    bytes.clamp(1, SERIAL_WRITE_SLICE_MAX_BYTES as u64) as usize
}

#[cfg(windows)]
fn windows_write_timeout_multiplier_ms(config: &SerialTransportConfig) -> u32 {
    let baud = u64::from(config.baud_rate.max(1));
    let scaled_bits = serial_frame_bits(config)
        .saturating_mul(1000)
        .saturating_mul(SERIAL_WRITE_WIRE_TIME_FACTOR);
    let milliseconds_per_byte = scaled_bits.saturating_add(baud - 1) / baud;
    milliseconds_per_byte.clamp(1, u64::from(u32::MAX)) as u32
}

#[cfg(windows)]
fn configure_windows_timeouts(
    port: &serialport::COMPort,
    config: &SerialTransportConfig,
) -> Result<(), TransportError> {
    // serialport's single timeout is mapped to both ReadFile and WriteFile on Windows. Keep the
    // actor's short read slice, but give writes an independent byte-scaled deadline so protocol-sized
    // frames (for example YMODEM 1 KiB packets) are not forced through the 50 ms read budget.
    // Configure this once when the COM handle is opened; per-packet SetCommTimeouts churn is avoided.
    let timeouts = COMMTIMEOUTS {
        ReadIntervalTimeout: u32::MAX,
        ReadTotalTimeoutMultiplier: u32::MAX,
        ReadTotalTimeoutConstant: SERIAL_READ_TIMEOUT.as_millis() as u32,
        WriteTotalTimeoutMultiplier: windows_write_timeout_multiplier_ms(config),
        WriteTotalTimeoutConstant: SERIAL_WRITE_TIMEOUT_MARGIN_MS,
    };

    if unsafe { SetCommTimeouts(port.as_raw_handle(), &timeouts) } == 0 {
        Err(TransportError::io(
            "serial_configure_timeouts",
            std::io::Error::last_os_error(),
        ))
    } else {
        Ok(())
    }
}

/// Snapshot of serial RS-232 modem input status lines (CTS / DSR / RI / CD).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SerialModemStatus {
    pub cts: bool,
    pub dsr: bool,
    pub ri: bool,
    pub cd: bool,
}

trait SerialLineControl {
    fn write_dtr(&mut self, asserted: bool) -> Result<(), serialport::Error>;
    fn write_rts(&mut self, asserted: bool) -> Result<(), serialport::Error>;
    fn set_break_line(&mut self) -> Result<(), serialport::Error>;
    fn clear_break_line(&mut self) -> Result<(), serialport::Error>;
    fn read_modem_lines(&mut self) -> Result<SerialModemStatus, serialport::Error>;
    fn write_data(&mut self, data: &[u8]) -> Result<(), std::io::Error>;
    fn flush_data(&mut self) -> Result<(), std::io::Error>;
}

impl SerialLineControl for Box<dyn serialport::SerialPort> {
    fn write_dtr(&mut self, asserted: bool) -> Result<(), serialport::Error> {
        self.write_data_terminal_ready(asserted)
    }

    fn write_rts(&mut self, asserted: bool) -> Result<(), serialport::Error> {
        self.write_request_to_send(asserted)
    }

    fn set_break_line(&mut self) -> Result<(), serialport::Error> {
        self.set_break()
    }

    fn clear_break_line(&mut self) -> Result<(), serialport::Error> {
        self.clear_break()
    }

    fn read_modem_lines(&mut self) -> Result<SerialModemStatus, serialport::Error> {
        Ok(SerialModemStatus {
            cts: self.read_clear_to_send()?,
            dsr: self.read_data_set_ready()?,
            ri: self.read_ring_indicator()?,
            cd: self.read_carrier_detect()?,
        })
    }

    fn write_data(&mut self, data: &[u8]) -> Result<(), std::io::Error> {
        self.write_all(data)
    }

    fn flush_data(&mut self) -> Result<(), std::io::Error> {
        self.flush()
    }
}

fn map_control_error(operation: &'static str, error: serialport::Error) -> TransportError {
    let kind = match error.kind() {
        serialport::ErrorKind::NoDevice => TransportErrorKind::DeviceNotFound,
        serialport::ErrorKind::InvalidInput => TransportErrorKind::InvalidConfiguration,
        serialport::ErrorKind::Io(io_kind) => match io_kind {
            std::io::ErrorKind::PermissionDenied => TransportErrorKind::PermissionDenied,
            std::io::ErrorKind::NotFound => TransportErrorKind::DeviceNotFound,
            std::io::ErrorKind::TimedOut => TransportErrorKind::Timeout,
            std::io::ErrorKind::WouldBlock => TransportErrorKind::DeviceBusy,
            std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe => {
                TransportErrorKind::ConnectionReset
            }
            _ => TransportErrorKind::Io,
        },
        serialport::ErrorKind::Unknown => TransportErrorKind::Io,
    };
    TransportError::new(kind, operation, error.to_string())
}

fn dispatch_serial_control(
    lines: &mut dyn SerialLineControl,
    flow_control: SerialFlowControl,
    break_state: &mut SerialBreakState,
    operation: &str,
    payload: TransportControlRequest,
) -> Result<TransportControlResponse, TransportError> {
    refresh_serial_break(lines, break_state, Instant::now())?;
    match operation {
        "set_dtr" => {
            let asserted = payload
                .get("asserted")
                .and_then(serde_json::Value::as_bool)
                .ok_or_else(|| {
                    TransportError::new(
                        TransportErrorKind::InvalidConfiguration,
                        "serial_set_dtr",
                        "missing boolean field 'asserted'",
                    )
                })?;
            lines
                .write_dtr(asserted)
                .map_err(|error| map_control_error("serial_set_dtr", error))?;
            Ok(serde_json::json!({ "dtr": asserted }))
        }
        "set_rts" => {
            if flow_control == SerialFlowControl::RtsCts {
                return Err(TransportError::new(
                    TransportErrorKind::InvalidConfiguration,
                    "serial_set_rts",
                    "RTS cannot be toggled manually while RTS/CTS hardware flow control is active",
                ));
            }
            let asserted = payload
                .get("asserted")
                .and_then(serde_json::Value::as_bool)
                .ok_or_else(|| {
                    TransportError::new(
                        TransportErrorKind::InvalidConfiguration,
                        "serial_set_rts",
                        "missing boolean field 'asserted'",
                    )
                })?;
            lines
                .write_rts(asserted)
                .map_err(|error| map_control_error("serial_set_rts", error))?;
            Ok(serde_json::json!({ "rts": asserted }))
        }
        "set_break" => {
            let active = payload
                .get("active")
                .and_then(serde_json::Value::as_bool)
                .ok_or_else(|| {
                    TransportError::new(
                        TransportErrorKind::InvalidConfiguration,
                        "serial_set_break",
                        "missing boolean field 'active'",
                    )
                })?;
            if active {
                lines
                    .set_break_line()
                    .map_err(|error| map_control_error("serial_set_break", error))?;
                break_state.active = true;
                break_state.deadline = None;
            } else {
                lines
                    .clear_break_line()
                    .map_err(|error| map_control_error("serial_set_break", error))?;
                break_state.active = false;
                break_state.deadline = None;
            }
            Ok(serde_json::json!({ "breakActive": active }))
        }
        "pulse_break" => {
            let duration_ms = payload
                .get("durationMs")
                .or_else(|| payload.get("duration_ms"))
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(SERIAL_BREAK_DEFAULT_MS);
            if !(SERIAL_BREAK_MIN_MS..=SERIAL_BREAK_MAX_MS).contains(&duration_ms) {
                return Err(TransportError::new(
                    TransportErrorKind::InvalidConfiguration,
                    "serial_pulse_break",
                    format!(
                        "BREAK pulse duration must be between {SERIAL_BREAK_MIN_MS} and {SERIAL_BREAK_MAX_MS} ms"
                    ),
                ));
            }
            let requested_deadline = Instant::now() + Duration::from_millis(duration_ms);
            if !break_state.active {
                lines
                    .set_break_line()
                    .map_err(|error| map_control_error("serial_pulse_break", error))?;
                break_state.active = true;
                break_state.deadline = Some(requested_deadline);
            } else if let Some(current_deadline) = break_state.deadline {
                // Overlapping timed pulses share one deadline; a shorter pulse must never cut an
                // earlier, longer pulse short.
                break_state.deadline = Some(current_deadline.max(requested_deadline));
            }
            // An explicitly held BREAK (set_break active without a deadline) stays held; a pulse
            // does not attach an auto-release deadline to it.
            Ok(serde_json::json!({ "durationMs": duration_ms, "breakActive": true }))
        }
        "break_status" => Ok(serde_json::json!({ "breakActive": break_state.active })),
        "read_modem_status" => {
            let status = lines
                .read_modem_lines()
                .map_err(|error| map_control_error("serial_read_modem_status", error))?;
            serde_json::to_value(status).map_err(|error| {
                TransportError::new(
                    TransportErrorKind::Io,
                    "serial_read_modem_status",
                    error.to_string(),
                )
            })
        }
        _ => Err(TransportError::unsupported(
            "serial_control",
            format!("unsupported serial control operation: {operation}"),
        )),
    }
}

#[derive(Debug, Default)]
struct SerialBreakState {
    active: bool,
    deadline: Option<Instant>,
}

/// Clear a timed BREAK pulse whose deadline has passed. Safe to call from the actor read loop and
/// before any control operation: the deadline is the single authority, so overlapping pulses only
/// extend it and a longer pulse is never cleared early by an older timer.
fn refresh_serial_break(
    lines: &mut dyn SerialLineControl,
    break_state: &mut SerialBreakState,
    now: Instant,
) -> Result<(), TransportError> {
    let Some(deadline) = break_state.deadline else {
        return Ok(());
    };
    if now < deadline {
        return Ok(());
    }
    lines
        .clear_break_line()
        .map_err(|error| map_control_error("serial_pulse_break_release", error))?;
    break_state.active = false;
    break_state.deadline = None;
    Ok(())
}

fn clear_break_for_handoff(
    lines: &mut dyn SerialLineControl,
    break_state: &mut SerialBreakState,
) -> Result<(), TransportError> {
    if !break_state.active {
        break_state.deadline = None;
        return Ok(());
    }
    lines
        .clear_break_line()
        .map_err(|error| map_control_error("serial_break_release", error))?;
    break_state.active = false;
    break_state.deadline = None;
    Ok(())
}

/// Perform the OS output drain that a previous [`flush_serial_data`] deferred because a timed
/// BREAK was still asserted. The flush only runs once the deadline is gone, so an unbounded
/// `FlushFileBuffers`/`tcdrain` wait can never extend the BREAK interval.
fn settle_deferred_flush(
    lines: &mut dyn SerialLineControl,
    break_state: &SerialBreakState,
    flush_pending: &mut bool,
) -> Result<(), TransportError> {
    if !*flush_pending || break_state.deadline.is_some() {
        return Ok(());
    }
    *flush_pending = false;
    lines
        .flush_data()
        .map_err(|error| TransportError::io("serial_flush", error))
}

fn refresh_and_settle_deferred_flush(
    lines: &mut dyn SerialLineControl,
    break_state: &mut SerialBreakState,
    flush_pending: &mut bool,
) -> Result<(), TransportError> {
    refresh_serial_break(lines, break_state, Instant::now())?;
    settle_deferred_flush(lines, break_state, flush_pending)
}

/// Submit `data` to the port.
///
/// Without a timed BREAK the whole buffer goes to the driver in one call, preserving the original
/// Windows per-write timeout budget (frame-scaled for the complete buffer) and avoiding slice
/// syscall overhead. Only while a timed BREAK is armed is the write split into bounded slices so
/// the deadline can be refreshed between them; once the pulse is cleared, the remaining bytes are
/// submitted as one whole-buffer write again. No slice performs an OS flush: `FlushFileBuffers`
/// and `tcdrain` ignore write timeouts under flow control, so draining is handled separately by
/// [`flush_serial_data`].
fn write_serial_data(
    lines: &mut dyn SerialLineControl,
    break_state: &mut SerialBreakState,
    flush_pending: &mut bool,
    data: &[u8],
    slice_bytes: usize,
) -> Result<(), TransportError> {
    if data.is_empty() {
        return Ok(());
    }
    let slice_bytes = slice_bytes.max(1);
    let mut offset = 0;
    while offset < data.len() {
        refresh_and_settle_deferred_flush(lines, break_state, flush_pending)?;
        let end = if break_state.deadline.is_some() {
            offset + (data.len() - offset).min(slice_bytes)
        } else {
            data.len()
        };
        lines
            .write_data(&data[offset..end])
            .map_err(|error| TransportError::io("serial_write", error))?;
        offset = end;
        refresh_and_settle_deferred_flush(lines, break_state, flush_pending)?;
    }
    Ok(())
}

/// Drain the port's output. While a timed BREAK is armed the OS drain is deferred: a
/// flow-controlled `FlushFileBuffers`/`tcdrain` can block without honoring write timeouts and
/// would keep the BREAK asserted past its deadline. The pending drain is performed once by a
/// later refresh after the pulse clears.
fn flush_serial_data(
    lines: &mut dyn SerialLineControl,
    break_state: &mut SerialBreakState,
    flush_pending: &mut bool,
) -> Result<(), TransportError> {
    // Refresh first so an expired pulse is cleared before deciding whether the flush may block.
    refresh_serial_break(lines, break_state, Instant::now())?;
    if break_state.deadline.is_some() {
        *flush_pending = true;
        return Ok(());
    }
    *flush_pending = false;
    lines
        .flush_data()
        .map_err(|error| TransportError::io("serial_flush", error))
}

pub struct SerialDriver {
    port: Box<dyn serialport::SerialPort>,
    flow_control: SerialFlowControl,
    break_state: SerialBreakState,
    write_slice_bytes: usize,
    flush_pending: bool,
}

impl SerialDriver {
    fn refresh_break(&mut self) -> Result<(), TransportError> {
        refresh_and_settle_deferred_flush(
            &mut self.port,
            &mut self.break_state,
            &mut self.flush_pending,
        )
    }
}

impl BlockingByteStream for SerialDriver {
    fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
        self.refresh_break()?;
        let result = match self.port.read(buf) {
            Ok(0) => Ok(ReadStatus::Idle),
            Ok(n) => Ok(ReadStatus::Data(n)),
            Err(error)
                if error.kind() == std::io::ErrorKind::TimedOut
                    || error.kind() == std::io::ErrorKind::WouldBlock =>
            {
                Ok(ReadStatus::Idle)
            }
            Err(error) => Err(TransportError::io("serial_read", error)),
        };
        self.refresh_break()?;
        result
    }

    fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
        write_serial_data(
            &mut self.port,
            &mut self.break_state,
            &mut self.flush_pending,
            data,
            self.write_slice_bytes,
        )
    }

    fn flush(&mut self) -> Result<(), TransportError> {
        flush_serial_data(
            &mut self.port,
            &mut self.break_state,
            &mut self.flush_pending,
        )
    }

    fn control(
        &mut self,
        operation: &str,
        payload: TransportControlRequest,
    ) -> Result<TransportControlResponse, TransportError> {
        // Refresh before dispatch so the control operation sees the same break state as reads.
        refresh_serial_break(&mut self.port, &mut self.break_state, Instant::now())?;
        let result = dispatch_serial_control(
            &mut self.port,
            self.flow_control,
            &mut self.break_state,
            operation,
            payload,
        );
        // A control operation may have cleared an explicit hold or observed an expired pulse;
        // a drain deferred during the asserted interval can now run outside it.
        settle_deferred_flush(&mut self.port, &self.break_state, &mut self.flush_pending)?;
        result
    }

    fn prepare_exclusive(&mut self) -> Result<(), TransportError> {
        clear_break_for_handoff(&mut self.port, &mut self.break_state)?;
        settle_deferred_flush(&mut self.port, &self.break_state, &mut self.flush_pending)
    }

    fn shutdown(&mut self) -> Result<(), TransportError> {
        // Closing the port discards any deferred drain; never block shutdown on a flow-controlled
        // flush for a session that is already ending.
        self.flush_pending = false;
        clear_break_for_handoff(&mut self.port, &mut self.break_state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serial_defaults_are_stable() {
        let config = SerialTransportConfig::default();
        assert_eq!(config.baud_rate, 115_200);
        assert_eq!(config.data_bits, 8);
        assert_eq!(config.parity, SerialParity::None);
        assert_eq!(config.stop_bits, SerialStopBits::One);
        assert_eq!(config.flow_control, SerialFlowControl::None);
        assert!(validate_config(&config).is_ok());
    }

    #[test]
    fn typed_link_fields_parse_from_wire_schema() {
        let config: SerialTransportConfig = serde_json::from_value(serde_json::json!({
            "baud_rate": 921600,
            "data_bits": 7,
            "parity": "even",
            "stop_bits": "2",
            "flow_control": "rts_cts"
        }))
        .unwrap();
        assert_eq!(config.parity, SerialParity::Even);
        assert_eq!(config.stop_bits, SerialStopBits::Two);
        assert_eq!(config.flow_control, SerialFlowControl::RtsCts);
    }

    #[test]
    fn invalid_serial_config_is_rejected_before_open() {
        let config = SerialTransportConfig {
            data_bits: 9,
            ..Default::default()
        };
        assert_eq!(
            validate_config(&config).unwrap_err().kind,
            TransportErrorKind::InvalidConfiguration
        );
    }

    #[test]
    fn serialport_error_kind_is_mapped_without_parsing_localized_text() {
        let permission = map_open_error(serialport::Error::new(
            serialport::ErrorKind::Io(std::io::ErrorKind::PermissionDenied),
            "localized message",
        ));
        assert_eq!(permission.kind, TransportErrorKind::PermissionDenied);

        let invalid = map_open_error(serialport::Error::new(
            serialport::ErrorKind::InvalidInput,
            "localized message",
        ));
        assert_eq!(invalid.kind, TransportErrorKind::InvalidConfiguration);
    }

    #[cfg(windows)]
    #[test]
    fn windows_write_deadline_covers_ymodem_1k_frame() {
        let config = SerialTransportConfig::default();
        let frame_len = 1029u64;
        let timeout_ms = frame_len * u64::from(windows_write_timeout_multiplier_ms(&config))
            + u64::from(SERIAL_WRITE_TIMEOUT_MARGIN_MS);
        let wire_ms = frame_len
            .saturating_mul(serial_frame_bits(&config))
            .saturating_mul(1000)
            .div_ceil(u64::from(config.baud_rate));

        assert!(timeout_ms >= wire_ms.saturating_mul(SERIAL_WRITE_WIRE_TIME_FACTOR));
        assert!(timeout_ms > SERIAL_READ_TIMEOUT.as_millis() as u64);
    }

    #[cfg(windows)]
    #[test]
    fn windows_write_deadline_scales_with_baud_rate() {
        let fast = SerialTransportConfig::default();
        let slow = SerialTransportConfig {
            baud_rate: 9_600,
            ..Default::default()
        };

        assert!(
            windows_write_timeout_multiplier_ms(&slow) > windows_write_timeout_multiplier_ms(&fast)
        );
    }

    #[derive(Default)]
    struct MockSerialLines {
        dtr: bool,
        rts: bool,
        break_active: bool,
        break_transitions: Vec<bool>,
        modem: Option<SerialModemStatus>,
        write_delay: Duration,
        flush_delay: Duration,
        events: Vec<String>,
        writes: Vec<Vec<u8>>,
        flush_calls: usize,
        flush_while_break_active: Vec<bool>,
    }

    impl SerialLineControl for MockSerialLines {
        fn write_dtr(&mut self, asserted: bool) -> Result<(), serialport::Error> {
            self.dtr = asserted;
            Ok(())
        }

        fn write_rts(&mut self, asserted: bool) -> Result<(), serialport::Error> {
            self.rts = asserted;
            Ok(())
        }

        fn set_break_line(&mut self) -> Result<(), serialport::Error> {
            self.break_active = true;
            self.break_transitions.push(true);
            self.events.push("set_break".into());
            Ok(())
        }

        fn clear_break_line(&mut self) -> Result<(), serialport::Error> {
            self.break_active = false;
            self.break_transitions.push(false);
            self.events.push("clear_break".into());
            Ok(())
        }

        fn read_modem_lines(&mut self) -> Result<SerialModemStatus, serialport::Error> {
            Ok(self.modem.unwrap_or(SerialModemStatus {
                cts: true,
                dsr: false,
                ri: true,
                cd: false,
            }))
        }

        fn write_data(&mut self, data: &[u8]) -> Result<(), std::io::Error> {
            if !self.write_delay.is_zero() {
                std::thread::sleep(self.write_delay);
            }
            self.writes.push(data.to_vec());
            self.events.push(format!("write:{}", data.len()));
            Ok(())
        }

        fn flush_data(&mut self) -> Result<(), std::io::Error> {
            self.flush_calls += 1;
            self.flush_while_break_active.push(self.break_active);
            if !self.flush_delay.is_zero() {
                std::thread::sleep(self.flush_delay);
            }
            self.events.push("flush".into());
            Ok(())
        }
    }

    #[test]
    fn serial_control_handles_dtr_rts_break_and_modem_status() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        let dtr = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_dtr",
            serde_json::json!({ "asserted": true }),
        )
        .unwrap();
        assert_eq!(dtr, serde_json::json!({ "dtr": true }));
        assert!(lines.dtr);

        let rts = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_rts",
            serde_json::json!({ "asserted": true }),
        )
        .unwrap();
        assert_eq!(rts, serde_json::json!({ "rts": true }));
        assert!(lines.rts);

        let pulse = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 10 }),
        )
        .unwrap();
        assert_eq!(
            pulse,
            serde_json::json!({ "durationMs": 10, "breakActive": true })
        );
        assert_eq!(lines.break_transitions, vec![true]);
        assert!(lines.break_active);
        assert!(break_state.deadline.is_some());

        let now = Instant::now() + Duration::from_millis(11);
        refresh_serial_break(&mut lines, &mut break_state, now).unwrap();
        let status = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "break_status",
            serde_json::json!({}),
        )
        .unwrap();
        assert_eq!(status, serde_json::json!({ "breakActive": false }));
        assert_eq!(lines.break_transitions, vec![true, false]);
        assert!(!lines.break_active);

        let modem = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "read_modem_status",
            serde_json::json!({}),
        )
        .unwrap();
        let parsed: SerialModemStatus = serde_json::from_value(modem).unwrap();
        assert_eq!(
            parsed,
            SerialModemStatus {
                cts: true,
                dsr: false,
                ri: true,
                cd: false,
            }
        );
    }

    #[test]
    fn serial_control_rejects_manual_rts_under_hardware_flow_control() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        let err = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::RtsCts,
            &mut break_state,
            "set_rts",
            serde_json::json!({ "asserted": true }),
        )
        .unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::InvalidConfiguration);
        assert!(!lines.rts);
    }

    #[test]
    fn serial_control_rejects_out_of_range_break_and_unknown_ops() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        let err = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 5_000 }),
        )
        .unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::InvalidConfiguration);

        let unknown = dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "nonexistent",
            serde_json::json!({}),
        )
        .unwrap_err();
        assert_eq!(unknown.kind, TransportErrorKind::Unsupported);
    }

    #[test]
    fn overlapping_break_pulses_extend_the_deadline_and_a_later_pulse_is_not_cut_short() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 50 }),
        )
        .unwrap();
        let first_deadline = break_state.deadline.expect("first deadline");
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 100 }),
        )
        .unwrap();
        let second_deadline = break_state.deadline.expect("second deadline");
        assert!(second_deadline > first_deadline);
        refresh_serial_break(
            &mut lines,
            &mut break_state,
            first_deadline + Duration::from_millis(1),
        )
        .unwrap();
        assert!(
            lines.break_active,
            "a later pulse must not be cleared by an older deadline"
        );
        refresh_serial_break(
            &mut lines,
            &mut break_state,
            second_deadline + Duration::from_millis(1),
        )
        .unwrap();
        assert!(!lines.break_active);
        assert_eq!(lines.break_transitions, vec![true, false]);
    }

    #[test]
    fn shorter_overlapping_pulse_does_not_shorten_the_active_deadline() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 200 }),
        )
        .unwrap();
        let long_deadline = break_state.deadline.expect("first deadline");
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 10 }),
        )
        .unwrap();
        assert_eq!(
            break_state.deadline,
            Some(long_deadline),
            "a shorter pulse must not cut the longer active pulse short"
        );
        refresh_serial_break(
            &mut lines,
            &mut break_state,
            long_deadline - Duration::from_millis(1),
        )
        .unwrap();
        assert!(lines.break_active);
        refresh_serial_break(
            &mut lines,
            &mut break_state,
            long_deadline + Duration::from_millis(1),
        )
        .unwrap();
        assert!(!lines.break_active);
        assert_eq!(lines.break_transitions, vec![true, false]);
    }

    #[test]
    fn pulse_does_not_schedule_auto_release_for_an_explicit_break_hold() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_break",
            serde_json::json!({ "active": true }),
        )
        .unwrap();
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 10 }),
        )
        .unwrap();
        assert!(break_state.deadline.is_none());
        refresh_serial_break(
            &mut lines,
            &mut break_state,
            Instant::now() + Duration::from_millis(50),
        )
        .unwrap();
        assert!(
            lines.break_active,
            "an explicit BREAK hold must remain held"
        );
    }

    #[test]
    fn handoff_clears_a_high_break_line() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_break",
            serde_json::json!({ "active": true }),
        )
        .unwrap();
        assert!(lines.break_active);
        refresh_serial_break(&mut lines, &mut break_state, Instant::now()).unwrap();
        assert!(lines.break_active);
        clear_break_for_handoff(&mut lines, &mut break_state).unwrap();
        assert!(!lines.break_active);
        assert!(!break_state.active);
        assert!(break_state.deadline.is_none());
    }

    #[test]
    fn timed_break_is_released_between_write_slices_before_the_write_drains() {
        // The first slice blocks longer than the pulse window, like a slow write on a low-baud
        // port. Once the pulse clears, the remaining bytes go out as one whole-buffer write.
        let mut lines = MockSerialLines {
            write_delay: Duration::from_millis(30),
            ..Default::default()
        };
        let mut break_state = SerialBreakState::default();
        let mut flush_pending = false;
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 10 }),
        )
        .unwrap();
        assert!(lines.break_active);

        write_serial_data(
            &mut lines,
            &mut break_state,
            &mut flush_pending,
            &[1, 2, 3, 4, 5, 6],
            2,
        )
        .unwrap();

        assert_eq!(lines.writes, vec![vec![1, 2], vec![3, 4, 5, 6]]);
        assert!(!break_state.active);
        assert!(!lines.break_active);
        assert_eq!(
            lines.flush_calls, 0,
            "a timed-BREAK write must not run the unbounded OS flush per slice"
        );
        assert!(!flush_pending);
        assert_eq!(
            lines.break_transitions,
            vec![true, false],
            "the expired pulse must be cleared once, not re-asserted or cleared per slice"
        );
        let clear_at = lines
            .events
            .iter()
            .position(|event| event == "clear_break")
            .expect("clear event");
        let second_write_at = lines
            .events
            .iter()
            .enumerate()
            .filter(|(_, event)| event.starts_with("write:"))
            .nth(1)
            .map(|(index, _)| index)
            .expect("second write event");
        assert!(
            clear_at < second_write_at,
            "BREAK must be released after the first slice instead of waiting for the whole write: {:?}",
            lines.events
        );
    }

    #[test]
    fn explicit_break_hold_is_not_released_by_write_slice_refreshes() {
        let mut lines = MockSerialLines {
            write_delay: Duration::from_millis(15),
            ..Default::default()
        };
        let mut break_state = SerialBreakState::default();
        let mut flush_pending = false;
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_break",
            serde_json::json!({ "active": true }),
        )
        .unwrap();

        write_serial_data(
            &mut lines,
            &mut break_state,
            &mut flush_pending,
            &[1, 2, 3, 4],
            2,
        )
        .unwrap();

        assert_eq!(
            lines.writes,
            vec![vec![1, 2, 3, 4]],
            "an explicit hold never arms a timed deadline, so the write keeps the whole-buffer path"
        );
        assert!(lines.break_active);
        assert!(break_state.active);
        assert!(break_state.deadline.is_none());
        assert_eq!(lines.break_transitions, vec![true]);
        assert_eq!(lines.flush_calls, 0);
    }

    #[test]
    fn timed_break_defers_os_flush_until_the_pulse_is_released() {
        // FlushFileBuffers/tcdrain ignore write timeouts under flow control; a slow flush must
        // never run while a timed BREAK is asserted or it would hold the line past its deadline.
        let mut lines = MockSerialLines {
            flush_delay: Duration::from_millis(200),
            ..Default::default()
        };
        let mut break_state = SerialBreakState::default();
        let mut flush_pending = false;
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 100 }),
        )
        .unwrap();
        assert!(lines.break_active);

        let started = Instant::now();
        flush_serial_data(&mut lines, &mut break_state, &mut flush_pending).unwrap();
        assert!(
            started.elapsed() < Duration::from_millis(150),
            "flush must return without waiting for the 200 ms OS drain while BREAK is armed"
        );
        assert_eq!(lines.flush_calls, 0);
        assert!(flush_pending, "the deferred OS drain must be remembered");

        // A refresh before the deadline neither releases the pulse nor drains.
        refresh_and_settle_deferred_flush(&mut lines, &mut break_state, &mut flush_pending)
            .unwrap();
        assert!(lines.break_active);
        assert_eq!(lines.flush_calls, 0);
        assert!(flush_pending);

        std::thread::sleep(Duration::from_millis(120));
        refresh_and_settle_deferred_flush(&mut lines, &mut break_state, &mut flush_pending)
            .unwrap();
        assert!(!lines.break_active);
        assert_eq!(
            lines.flush_calls, 1,
            "the deferred drain must run exactly once after the pulse clears"
        );
        assert_eq!(
            lines.flush_while_break_active,
            vec![false],
            "the OS drain must happen outside the asserted BREAK interval"
        );
        assert!(!flush_pending);

        // Further refreshes must not repeat the deferred drain.
        refresh_and_settle_deferred_flush(&mut lines, &mut break_state, &mut flush_pending)
            .unwrap();
        assert_eq!(lines.flush_calls, 1);
        assert!(!flush_pending);
    }

    #[test]
    fn flush_after_an_expired_pulse_clears_break_and_drains_once() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        let mut flush_pending = false;
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "pulse_break",
            serde_json::json!({ "durationMs": 10 }),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(15));

        flush_serial_data(&mut lines, &mut break_state, &mut flush_pending).unwrap();

        assert!(!lines.break_active);
        assert_eq!(lines.flush_calls, 1);
        assert_eq!(lines.flush_while_break_active, vec![false]);
        assert!(!flush_pending);
    }

    #[test]
    fn normal_writes_stay_whole_buffer_with_the_original_timeout_budget() {
        let mut lines = MockSerialLines::default();
        let mut break_state = SerialBreakState::default();
        let mut flush_pending = false;
        // A 1 KiB YMODEM data frame (1029 bytes) with no timed BREAK must be submitted in a
        // single write so the frame-scaled Windows COMMTIMEOUTS budget covers the whole frame
        // instead of a small per-slice budget.
        let frame = vec![0xA5u8; 1029];
        write_serial_data(&mut lines, &mut break_state, &mut flush_pending, &frame, 9).unwrap();
        assert_eq!(
            lines.writes,
            vec![frame.clone()],
            "ordinary writes must not be sliced into small per-WriteFile timeout budgets"
        );
        assert_eq!(lines.events, vec!["write:1029"]);
        assert_eq!(lines.flush_calls, 0);
        assert!(!flush_pending);

        // Explicit BREAK holds carry no timed deadline and keep the whole-buffer write path.
        dispatch_serial_control(
            &mut lines,
            SerialFlowControl::None,
            &mut break_state,
            "set_break",
            serde_json::json!({ "active": true }),
        )
        .unwrap();
        lines.writes.clear();
        lines.events.clear();
        let second = vec![0x5Au8; 1024];
        write_serial_data(&mut lines, &mut break_state, &mut flush_pending, &second, 9).unwrap();
        assert_eq!(lines.writes, vec![second]);
        assert!(lines.break_active);
        assert!(break_state.deadline.is_none());
        assert_eq!(lines.flush_calls, 0);
    }

    #[test]
    fn write_slice_size_targets_a_bounded_wire_time() {
        let config = SerialTransportConfig::default();
        assert_eq!(serial_frame_bits(&config), 10);
        assert_eq!(serial_write_slice_bytes(&config), 115);

        let has_parity_and_two_stop_bits = SerialTransportConfig {
            parity: SerialParity::Even,
            stop_bits: SerialStopBits::Two,
            ..Default::default()
        };
        assert_eq!(serial_frame_bits(&has_parity_and_two_stop_bits), 12);
        assert_eq!(serial_write_slice_bytes(&has_parity_and_two_stop_bits), 96);

        let slow = SerialTransportConfig {
            baud_rate: 9_600,
            ..Default::default()
        };
        assert_eq!(serial_write_slice_bytes(&slow), 9);

        let very_slow = SerialTransportConfig {
            baud_rate: 300,
            ..Default::default()
        };
        assert_eq!(serial_write_slice_bytes(&very_slow), 1);
        assert!(
            serial_write_slice_bytes(&SerialTransportConfig {
                baud_rate: 4_000_000,
                ..Default::default()
            }) <= SERIAL_WRITE_SLICE_MAX_BYTES
        );
    }
}
