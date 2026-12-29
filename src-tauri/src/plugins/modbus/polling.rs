use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::plugins::modbus::capability::validate_client_unit_id;
use crate::plugins::modbus::client::{ModbusClient, TransactionResult, TransactionStatus};
use crate::plugins::modbus::codec::ModbusRequest;
use crate::plugins::modbus::config::ModbusMode;
use crate::plugins::modbus::response::SemanticResponse;
use crate::plugins::modbus::value::{decode_register_bytes, required_registers, ValueFormat};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WatchRow {
    pub id: String,
    pub enabled: bool,
    pub name: String,
    pub unit_id: u8,
    pub request: ModbusRequest,
    #[serde(default = "default_period")]
    pub period_ms: u64,
    #[serde(default)]
    pub format: Option<ValueFormat>,
}

fn default_period() -> u64 {
    1000
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchValue {
    pub row_id: String,
    pub status: TransactionStatus,
    pub value: Option<serde_json::Value>,
    pub raw: Vec<u8>,
    pub latency_ms: u128,
    pub message: Option<String>,
    pub updated_at_ms: u64,
}

/// One observation emitted by a Watch poll for the live signal pipeline.
#[derive(Debug, Clone, PartialEq)]
pub enum WatchObservation {
    /// The poll succeeded and produced a finite numeric sample for the row.
    Value { channel: String, value: f64 },
    /// The poll failed (timeout, exception, protocol/transport error, ...): the row's signal
    /// channel receives an explicit gap instead of a silent hole or a repeated stale value.
    Failed { channel: String },
}

pub type WatchSampleSink = Arc<dyn Fn(WatchObservation) + Send + Sync>;

/// Signal channel label for a Watch row: its display name (trimmed), falling back to the unique
/// row id when unnamed. `validate_rows` rejects duplicate effective labels so two rows can never
/// silently collapse into one signal channel.
fn watch_channel_label(row: &WatchRow) -> &str {
    let name = row.name.trim();
    if name.is_empty() {
        row.id.as_str()
    } else {
        name
    }
}

pub struct WatchScheduler {
    client: Arc<ModbusClient>,
    rows: Arc<Mutex<Arc<[WatchRow]>>>,
    values: Arc<Mutex<HashMap<String, WatchValue>>>,
    running: Arc<AtomicBool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl WatchScheduler {
    pub fn new(client: Arc<ModbusClient>) -> Self {
        Self {
            client,
            rows: Arc::default(),
            values: Arc::new(Mutex::new(HashMap::new())),
            running: Arc::new(AtomicBool::new(false)),
            worker: Mutex::new(None),
        }
    }

    /// First effective signal-channel label shared by more than one row, if any.
    ///
    /// Watch rows are plotted by label, so distinct rows with the same label (including an
    /// unnamed row whose id collides with another row's name) would silently merge into one
    /// channel. Validation rejects that configuration up front.
    pub fn duplicate_label(rows: &[WatchRow]) -> Option<String> {
        let mut seen = std::collections::HashSet::with_capacity(rows.len());
        for row in rows {
            let label = watch_channel_label(row);
            if !seen.insert(label) {
                return Some(label.to_string());
            }
        }
        None
    }

    pub fn validate_rows(rows: &[WatchRow], mode: ModbusMode) -> Result<(), String> {
        let mut ids = std::collections::HashSet::with_capacity(rows.len());
        if let Some(label) = Self::duplicate_label(rows) {
            return Err(format!(
                "duplicate watch row label '{label}': rows are plotted by label, give each row a distinct name"
            ));
        }
        for row in rows {
            if row.id.trim().is_empty() {
                return Err("watch row id cannot be empty".into());
            }
            if !ids.insert(row.id.as_str()) {
                return Err(format!("duplicate watch row id: {}", row.id));
            }
            validate_client_unit_id(mode, row.unit_id)
                .map_err(|error| format!("watch row {} invalid target: {error}", row.id))?;
            if row.period_ms < 20 || row.period_ms > 86_400_000 {
                return Err(format!(
                    "watch row {} period must be 20..=86400000 ms",
                    row.id
                ));
            }
            crate::plugins::modbus::codec::encode_request(&row.request)
                .map_err(|error| format!("watch row {} invalid request: {error}", row.id))?;
            match &row.request {
                ModbusRequest::ReadBits { .. } => {
                    if row.format.is_some() {
                        return Err(format!(
                            "watch row {} bit area must not use register value format",
                            row.id
                        ));
                    }
                }
                ModbusRequest::ReadRegisters { quantity, .. } => {
                    let format = row.format.as_ref().ok_or_else(|| {
                        format!("watch row {} register area requires a value format", row.id)
                    })?;
                    if let Some(required) = required_registers(format) {
                        if *quantity != required {
                            return Err(format!(
                                "watch row {} value format requires exactly {required} register(s)",
                                row.id
                            ));
                        }
                    }
                }
                _ => {
                    return Err(format!(
                        "watch row {} must use a standard read area",
                        row.id
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn set_rows(&self, rows: Vec<WatchRow>) -> Result<(), String> {
        Self::validate_rows(&rows, self.client.mode())?;
        let mut current = self.rows.lock().map_err(|e| e.to_string())?;
        if current.as_ref() == rows.as_slice() {
            return Ok(());
        }
        let unchanged: std::collections::HashSet<_> = rows
            .iter()
            .filter(|row| current.contains(row))
            .map(|row| row.id.as_str())
            .collect();
        self.values
            .lock()
            .map_err(|e| e.to_string())?
            .retain(|id, _| unchanged.contains(id.as_str()));
        *current = rows.into();
        Ok(())
    }

    pub fn rows(&self) -> Vec<WatchRow> {
        self.rows.lock().unwrap_or_else(|e| e.into_inner()).to_vec()
    }

    pub fn counts(&self) -> (usize, usize) {
        let rows = self.rows.lock().unwrap_or_else(|e| e.into_inner());
        (rows.iter().filter(|row| row.enabled).count(), rows.len())
    }

    pub fn values(&self) -> Vec<WatchValue> {
        let mut values: Vec<_> = self
            .values
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        values.sort_by_key(|value| value.updated_at_ms);
        values
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Acquire)
    }

    pub fn start_with_sink(&self, sample_sink: Option<WatchSampleSink>) {
        let mut worker_slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if self.running.swap(true, Ordering::AcqRel) {
            return;
        }
        let running = self.running.clone();
        let rows = self.rows.clone();
        let values = self.values.clone();
        let client = self.client.clone();
        let worker = std::thread::spawn(move || {
            let mut next: HashMap<String, Instant> = HashMap::new();
            let mut previous = Arc::default();
            while running.load(Ordering::Acquire) {
                let snapshot = rows.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if !Arc::ptr_eq(&previous, &snapshot) {
                    next.clear();
                    previous = snapshot.clone();
                }
                let now = Instant::now();
                for row in snapshot.iter().filter(|row| row.enabled) {
                    if !running.load(Ordering::Acquire)
                        || !Arc::ptr_eq(&snapshot, &rows.lock().unwrap_or_else(|e| e.into_inner()))
                    {
                        break;
                    }
                    let due = next.get(&row.id).copied().unwrap_or(now);
                    if now < due {
                        continue;
                    }
                    let result = client.execute(row.unit_id, row.request.clone());
                    let current = rows.lock().unwrap_or_else(|e| e.into_inner());
                    if !running.load(Ordering::Acquire) || !Arc::ptr_eq(&snapshot, &current) {
                        break;
                    }
                    let value = watch_value(row, &result);
                    if let Some(sink) = sample_sink.as_ref() {
                        let channel = watch_channel_label(row);
                        if value.status == TransactionStatus::Success {
                            if let Some(num) = watch_numeric_sample(&value) {
                                sink(WatchObservation::Value {
                                    channel: channel.to_string(),
                                    value: num,
                                });
                            }
                        } else {
                            // Failed transactions are explicit signal gaps for that row only.
                            sink(WatchObservation::Failed {
                                channel: channel.to_string(),
                            });
                        }
                    }
                    values
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(row.id.clone(), value);
                    next.insert(
                        row.id.clone(),
                        Instant::now() + Duration::from_millis(row.period_ms),
                    );
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        *worker_slot = Some(worker);
    }

    pub fn stop(&self) {
        let mut slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        self.signal_stop();
        if let Some(worker) = slot.take() {
            let _ = worker.join();
        }
    }

    /// Non-blocking cancellation for the bounded drain loop. Completion is observed by
    /// [`activity_active`](Self::activity_active), which remains true until the worker has
    /// actually returned from a possibly blocking protocol transaction.
    pub fn signal_stop(&self) {
        self.running.store(false, Ordering::Release);
    }

    /// True while the desired state is running or the worker thread is still alive.
    pub fn activity_active(&self) -> bool {
        if self.running.load(Ordering::Acquire) {
            return true;
        }
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if worker.as_ref().is_some_and(|handle| handle.is_finished()) {
            worker.take();
        }
        worker.is_some()
    }
}

impl Drop for WatchScheduler {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
        let worker = match self.worker.get_mut() {
            Ok(worker) => worker.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
}

fn watch_value(row: &WatchRow, result: &TransactionResult) -> WatchValue {
    let (raw, value) = if result.status != TransactionStatus::Success {
        (Vec::new(), None)
    } else {
        match result.semantic_response.as_ref() {
            Some(SemanticResponse::Bits { values }) => {
                let value = if values.len() == 1 {
                    values.first().copied().map(serde_json::Value::Bool)
                } else {
                    Some(serde_json::Value::Array(
                        values
                            .iter()
                            .copied()
                            .map(serde_json::Value::Bool)
                            .collect(),
                    ))
                };
                (values.iter().map(|value| u8::from(*value)).collect(), value)
            }
            Some(SemanticResponse::Registers { values }) => {
                let raw = values
                    .iter()
                    .flat_map(|value| value.to_be_bytes())
                    .collect::<Vec<_>>();
                let value = row
                    .format
                    .as_ref()
                    .and_then(|format| decode_register_bytes(&raw, format).ok());
                (raw, value)
            }
            _ => (Vec::new(), None),
        }
    };

    WatchValue {
        row_id: row.id.clone(),
        status: result.status,
        value,
        raw,
        latency_ms: result.latency_ms,
        message: result.message.clone(),
        updated_at_ms: chrono::Utc::now().timestamp_millis().max(0) as u64,
    }
}

fn watch_numeric_sample(watch: &WatchValue) -> Option<f64> {
    if watch.status != TransactionStatus::Success {
        return None;
    }
    match watch.value.as_ref()? {
        serde_json::Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        serde_json::Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::modbus::codec::{BitReadArea, RegisterReadArea};
    use crate::plugins::modbus::config::{ModbusConfig, ModbusRole};
    use crate::plugins::modbus::value::{ByteOrder, ValueType, WordOrder};
    use crate::transport::{BlockingByteStream, DataPlaneRuntime, ReadStatus, TransportError};

    struct IdleDriver;

    impl BlockingByteStream for IdleDriver {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    fn register_format(value_type: ValueType) -> ValueFormat {
        ValueFormat {
            value_type,
            byte_order: ByteOrder::Big,
            word_order: WordOrder::Normal,
            scale: 1.0,
            offset: 0.0,
            unit: String::new(),
            bit: None,
        }
    }

    fn row(id: &str, period_ms: u64) -> WatchRow {
        WatchRow {
            id: id.into(),
            enabled: true,
            name: id.into(),
            unit_id: 1,
            request: ModbusRequest::ReadRegisters {
                area: RegisterReadArea::HoldingRegisters,
                address: 0,
                quantity: 1,
            },
            period_ms,
            format: Some(register_format(ValueType::UInt16)),
        }
    }

    fn client() -> Arc<ModbusClient> {
        let config = ModbusConfig {
            mode: ModbusMode::Rtu,
            role: ModbusRole::Client,
            serial_port: "test".into(),
            response_timeout_ms: 5,
            ..Default::default()
        };
        Arc::new(
            ModbusClient::new(
                config.validated().expect("valid polling test config"),
                DataPlaneRuntime::spawn(Box::new(IdleDriver)),
            )
            .expect("client runtime"),
        )
    }

    #[test]
    fn watch_rows_reject_duplicate_ids_and_invalid_periods() {
        assert!(WatchScheduler::validate_rows(&[row("a", 19)], ModbusMode::Rtu).is_err());
        assert!(
            WatchScheduler::validate_rows(&[row("a", 1000), row("a", 1000)], ModbusMode::Rtu)
                .is_err()
        );
        assert!(WatchScheduler::validate_rows(&[row("a", 1000)], ModbusMode::Rtu).is_ok());
    }

    #[test]
    fn watch_rows_reject_write_requests() {
        let mut invalid = row("write", 1000);
        invalid.request = ModbusRequest::WriteSingleRegister {
            address: 0,
            value: 1,
        };
        assert!(WatchScheduler::validate_rows(&[invalid], ModbusMode::Rtu).is_err());
    }

    #[test]
    fn watch_rows_reuse_protocol_quantity_validation() {
        let mut bits = row("bits", 1000);
        bits.request = ModbusRequest::ReadBits {
            area: BitReadArea::Coils,
            address: 0,
            quantity: 2001,
        };
        bits.format = None;
        assert!(WatchScheduler::validate_rows(&[bits], ModbusMode::Rtu).is_err());

        let mut registers = row("registers", 1000);
        registers.request = ModbusRequest::ReadRegisters {
            area: RegisterReadArea::HoldingRegisters,
            address: 0,
            quantity: 126,
        };
        registers.format = Some(register_format(ValueType::Hex));
        assert!(WatchScheduler::validate_rows(&[registers], ModbusMode::Rtu).is_err());
    }

    #[test]
    fn bit_rows_do_not_accept_register_value_format() {
        let mut invalid = row("bit", 1000);
        invalid.request = ModbusRequest::ReadBits {
            area: BitReadArea::Coils,
            address: 0,
            quantity: 1,
        };
        assert!(WatchScheduler::validate_rows(&[invalid.clone()], ModbusMode::Rtu).is_err());
        invalid.format = None;
        assert!(WatchScheduler::validate_rows(&[invalid], ModbusMode::Rtu).is_ok());
    }

    #[test]
    fn fixed_scalar_width_must_match_request_quantity() {
        let mut invalid = row("float", 1000);
        invalid.format = Some(register_format(ValueType::Float32));
        assert!(WatchScheduler::validate_rows(&[invalid.clone()], ModbusMode::Rtu).is_err());
        invalid.request = ModbusRequest::ReadRegisters {
            area: RegisterReadArea::HoldingRegisters,
            address: 0,
            quantity: 2,
        };
        assert!(WatchScheduler::validate_rows(&[invalid], ModbusMode::Rtu).is_ok());
    }

    #[test]
    fn serial_watch_rejects_reserved_unit() {
        let mut invalid = row("unit", 1000);
        invalid.unit_id = 248;
        assert!(WatchScheduler::validate_rows(&[invalid], ModbusMode::Rtu).is_err());
    }

    #[test]
    fn watch_runtime_stays_running_until_explicit_stop() {
        let client = client();
        let scheduler = WatchScheduler::new(client.clone());
        scheduler.set_rows(vec![row("live", 20)]).unwrap();
        scheduler.start_with_sink(None);
        std::thread::sleep(Duration::from_millis(30));
        assert!(scheduler.is_running());
        scheduler.stop();
        assert!(!scheduler.is_running());
        client.shutdown();
    }

    #[test]
    fn watch_rows_reject_duplicate_labels_that_would_merge_signal_channels() {
        let mut first = row("a", 1000);
        first.name = "Holding 0".into();
        let mut second = row("b", 1000);
        second.name = " Holding 0 ".into();
        assert_eq!(
            WatchScheduler::duplicate_label(&[first.clone(), second.clone()]),
            Some("Holding 0".to_string())
        );
        let error = WatchScheduler::validate_rows(&[first, second], ModbusMode::Rtu)
            .expect_err("duplicate labels must be rejected");
        assert!(error.contains("duplicate watch row label"), "{error}");

        // Unnamed rows fall back to their unique row ids, so they remain distinct channels.
        let mut unnamed_a = row("a", 1000);
        unnamed_a.name.clear();
        let mut unnamed_b = row("b", 1000);
        unnamed_b.name.clear();
        assert!(
            WatchScheduler::validate_rows(&[unnamed_a.clone(), unnamed_b], ModbusMode::Rtu).is_ok()
        );

        // A label that collides with another row's id fallback is rejected too.
        let mut named = row("c", 1000);
        named.name = "a".into();
        assert!(WatchScheduler::validate_rows(&[unnamed_a, named], ModbusMode::Rtu).is_err());
    }

    struct RespondingTcpDriver {
        pending: Arc<Mutex<std::collections::VecDeque<Vec<u8>>>>,
    }

    impl BlockingByteStream for RespondingTcpDriver {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if let Some(chunk) = self.pending.lock().unwrap().pop_front() {
                let n = chunk.len().min(buf.len());
                buf[..n].copy_from_slice(&chunk[..n]);
                return Ok(ReadStatus::Data(n));
            }
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
            // Modbus TCP read-holding-registers request: answer address 0 with value 42 and
            // leave every other address unanswered so that row times out.
            if data.len() >= 12 && data[7] == 0x03 && data[8] == 0 && data[9] == 0 {
                let unit = data[6];
                self.pending.lock().unwrap().push_back(vec![
                    data[0], data[1], 0x00, 0x00, 0x00, 0x05, unit, 0x03, 0x02, 0x00, 0x2A,
                ]);
            }
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    fn read_holding_row(id: &str, name: &str, address: u16) -> WatchRow {
        let mut row = row(id, 20);
        row.name = name.into();
        row.unit_id = 1;
        row.request = ModbusRequest::ReadRegisters {
            area: RegisterReadArea::HoldingRegisters,
            address,
            quantity: 1,
        };
        row
    }

    #[test]
    fn watch_sink_reports_value_for_success_and_failed_observation_for_timeout() {
        let config = ModbusConfig {
            mode: ModbusMode::Tcp,
            role: ModbusRole::Client,
            response_timeout_ms: 30,
            read_retries: 0,
            ..Default::default()
        };
        let runtime = DataPlaneRuntime::spawn(Box::new(RespondingTcpDriver {
            pending: Arc::new(Mutex::new(std::collections::VecDeque::new())),
        }));
        let client = Arc::new(ModbusClient::new(config.validated().unwrap(), runtime).unwrap());
        let scheduler = WatchScheduler::new(client.clone());
        scheduler
            .set_rows(vec![
                read_holding_row("ok-row", "OK channel", 0),
                read_holding_row("fail-row", "Failed channel", 1),
            ])
            .unwrap();

        let (tx, rx) = std::sync::mpsc::channel::<WatchObservation>();
        scheduler.start_with_sink(Some(Arc::new(move |observation| {
            let _ = tx.send(observation);
        })));

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut saw_value = None;
        let mut saw_failure = None;
        while Instant::now() < deadline && (saw_value.is_none() || saw_failure.is_none()) {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(WatchObservation::Value { channel, value }) => {
                    saw_value = Some((channel, value))
                }
                Ok(WatchObservation::Failed { channel }) => saw_failure = Some(channel),
                Err(_) => {}
            }
        }
        assert_eq!(saw_value, Some(("OK channel".to_string(), 42.0)));
        assert_eq!(
            saw_failure.as_deref(),
            Some("Failed channel"),
            "a timed-out poll must be reported as a failed observation for that row"
        );

        scheduler.stop();
        client.shutdown();
    }
}
