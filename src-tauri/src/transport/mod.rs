//! Protocol-agnostic transport runtime.
//!
//! The transport layer owns physical byte/datagram resources. Protocol/session code consumes
//! DataPlane handles and never depends on the concrete driver or its blocking model.

pub mod error;
pub mod runtime;
pub mod serial;
pub mod stream;
pub mod tcp;
pub mod udp;

pub use error::{TransportError, TransportErrorKind};
#[allow(unused_imports)]
pub use runtime::{
    ClockDomain, DataPlaneEvent, DataPlaneHandle, DataPlaneRuntime, DataPlaneSubscription,
    DataPlaneSubscriptionEnd, EventTimestamp, ExclusiveIo, OverflowPolicy,
    SubscriptionConfirmation, SubscriptionFilter, TransportCloseInfo,
};
#[allow(unused_imports)]
pub use stream::{
    AsyncBridgeDriver, AsyncByteStream, BlockingByteStream, ReadStatus, StreamCloseMetadata,
    TransportControlRequest, TransportControlResponse,
};
