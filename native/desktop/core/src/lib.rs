//! Shared desktop business logic. No window, WebView, or Node dependencies.
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(clippy::undocumented_unsafe_blocks)]

pub mod desktop;
pub mod model;
pub mod platform;
pub mod privacy;
pub mod protocol;
pub mod service;
mod session;
pub mod store;
pub mod update;
pub mod validate;
