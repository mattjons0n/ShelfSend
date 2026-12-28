//! Messages between the bridge script in the page and this app.
//! Keep this in step with `client/src/windows-app/host.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Deserialize, PartialEq)]
pub struct Request {
    pub id: u64,
    #[serde(flatten)]
    pub operation: Operation,
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Operation {
    Connect,
    Disconnect,
    Storages,
    Children { parent: String },
    Info { object: String },
    Delete { object: String },
    OpenRead { object: String },
    Read { length: u32 },
    Create { parent: String, name: String, size: u64, modified: String },
    Write { data: String },
    Commit,
    Abort,
    Status { text: String },
}

impl Operation {
    /// Names the operation for the log, without book titles or file contents.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Connect => "connect",
            Self::Disconnect => "disconnect",
            Self::Storages => "storages",
            Self::Children { .. } => "children",
            Self::Info { .. } => "info",
            Self::Delete { .. } => "delete",
            Self::OpenRead { .. } => "openRead",
            Self::Read { .. } => "read",
            Self::Create { .. } => "create",
            Self::Write { .. } => "write",
            Self::Commit => "commit",
            Self::Abort => "abort",
            Self::Status { .. } => "status",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    NoKindle,
    SeveralKindles,
    NotConnected,
    Disconnected,
    NotFound,
    AccessDenied,
    StorageFull,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Failure {
    pub code: ErrorCode,
    pub message: String,
}

impl Failure {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub vendor_id: u16,
    pub product_id: u16,
    pub manufacturer: String,
    pub model: String,
    pub firmware: String,
    pub serial_number: String,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Storage {
    pub id: String,
    pub description: String,
    pub capacity: u64,
    pub free: u64,
    pub writable: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Object {
    pub id: String,
    pub parent_id: String,
    pub name: String,
    pub folder: bool,
    pub format: u16,
    pub size: u64,
    pub modified: String,
    pub is_protected: bool,
}

pub fn reply(id: u64, result: Result<Value, Failure>) -> Value {
    match result {
        Ok(value) => json!({ "id": id, "ok": value }),
        Err(failure) => json!({ "id": id, "error": failure }),
    }
}

pub fn disconnected_event() -> Value {
    json!({ "event": "disconnected" })
}

/// The script that hands a message to the page. JSON is valid JavaScript.
pub fn deliver(message: &Value) -> String {
    format!("window.__shelfsendReceive?.({message})")
}

/// Finds an Amazon device's USB IDs in a Windows device path such as
/// `\\?\usb#vid_1949&pid_9981#g000…#{6ac27878-…}`.
pub fn kindle_usb_ids(device_path: &str) -> Option<(u16, u16)> {
    let path = device_path.to_ascii_lowercase();
    let id = |key: &str| {
        let start = path.find(key)? + key.len();
        u16::from_str_radix(path.get(start..start + 4)?, 16).ok()
    };
    let (vendor, product) = (id("vid_")?, id("pid_")?);
    (vendor == 0x1949).then_some((vendor, product))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Request {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn reads_the_bridge_scripts_messages() {
        assert_eq!(
            parse(r#"{"id":1788000000000000,"op":"connect"}"#),
            Request { id: 1_788_000_000_000_000, operation: Operation::Connect }
        );
        assert_eq!(
            parse(r#"{"id":2,"op":"openRead","object":"o1A"}"#).operation,
            Operation::OpenRead { object: "o1A".into() }
        );
        assert_eq!(
            parse(
                r#"{"id":3,"op":"create","parent":"o1","name":"A \"b\".azw3","size":5,"modified":""}"#
            )
            .operation,
            Operation::Create {
                parent: "o1".into(),
                name: "A \"b\".azw3".into(),
                size: 5,
                modified: String::new(),
            }
        );
        assert!(serde_json::from_str::<Request>(r#"{"id":4,"op":"format"}"#).is_err());
    }

    #[test]
    fn writes_replies_the_bridge_script_understands() {
        let failure = Failure::new(ErrorCode::NoKindle, "Plug it in");
        assert_eq!(
            deliver(&reply(7, Err(failure))),
            r#"window.__shelfsendReceive?.({"error":{"code":"no-kindle","message":"Plug it in"},"id":7})"#
        );
        let object = Object {
            id: "o1".into(),
            parent_id: "s10001".into(),
            name: "documents".into(),
            folder: true,
            format: 0x3001,
            size: 0,
            modified: String::new(),
            is_protected: false,
        };
        let value = serde_json::to_value(object).unwrap();
        assert_eq!(value["parentId"], "s10001");
        assert_eq!(value["isProtected"], false);
    }

    #[test]
    fn recognises_only_amazon_devices() {
        assert_eq!(
            kindle_usb_ids(
                r"\\?\USB#VID_1949&PID_9981#G000AA#{6ac27878-a6fa-4155-ba85-f98f491d4f33}"
            ),
            Some((0x1949, 0x9981))
        );
        assert_eq!(
            kindle_usb_ids(r"\\?\usb#vid_1949&pid_9981&mi_00#7&1&0&0000#{6ac27878}"),
            Some((0x1949, 0x9981))
        );
        assert_eq!(kindle_usb_ids(r"\\?\usb#vid_18d1&pid_4ee1#x#{6ac27878}"), None);
        assert_eq!(kindle_usb_ids(r"\\?\swd#wpdbusenum#{abc}#0000"), None);
        assert_eq!(kindle_usb_ids(r"\\?\usb#vid_19"), None);
    }
}
