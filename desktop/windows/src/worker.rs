//! Runs every Kindle operation on one thread, in the order the page asked.

use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::thread;
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use serde_json::{json, Value};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use crate::files::log;
use crate::kindle::Kindle;
use crate::protocol::{disconnected_event, reply, ErrorCode, Failure, Operation, Request};

/// How often to check that an idle Kindle is still plugged in.
const PRESENCE_CHECK: Duration = Duration::from_secs(2);
const MAX_READ_BYTES: u32 = 4 * 1024 * 1024;

pub enum Job {
    Page(Request),
    /// The page went away, so nobody is using the connection any more.
    Reset,
}

pub fn start(send: impl Fn(Value) + Send + 'static) -> Sender<Job> {
    let (jobs, inbox) = channel();
    thread::spawn(move || {
        if let Err(error) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok() {
            log(&format!("Windows component setup failed: {error}"));
        }
        let mut kindle: Option<Kindle> = None;
        loop {
            match inbox.recv_timeout(PRESENCE_CHECK) {
                Ok(Job::Reset) => kindle = None,
                Ok(Job::Page(request)) => {
                    let name = request.operation.name();
                    let mut result = perform(&mut kindle, request.operation);
                    let mut unplugged = false;
                    if let Err(failure) = &mut result {
                        if kindle.as_ref().is_some_and(|kindle| !kindle.is_present()) {
                            kindle = None;
                            unplugged = true;
                            failure.code = ErrorCode::Disconnected;
                        }
                        log(&format!("{name}: {}", failure.message));
                    }
                    send(reply(request.id, result));
                    if unplugged {
                        send(disconnected_event());
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if kindle.as_ref().is_some_and(|kindle| !kindle.is_present()) {
                        kindle = None;
                        log("The Kindle was unplugged");
                        send(disconnected_event());
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    });
    jobs
}

fn perform(slot: &mut Option<Kindle>, operation: Operation) -> Result<Value, Failure> {
    match operation {
        Operation::Connect => {
            // Let go of an earlier connection before opening a new one.
            *slot = None;
            let (kindle, device) = Kindle::connect()?;
            log(&format!(
                "Connected to {} {} (USB {:04x}:{:04x}, firmware {})",
                device.manufacturer,
                device.model,
                device.vendor_id,
                device.product_id,
                device.firmware
            ));
            *slot = Some(kindle);
            return Ok(json!(device));
        }
        Operation::Disconnect => {
            *slot = None;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let kindle = slot
        .as_mut()
        .ok_or_else(|| Failure::new(ErrorCode::NotConnected, "No Kindle is connected."))?;
    Ok(match operation {
        Operation::Storages => json!(kindle.storages()?),
        Operation::Children { parent } => json!(kindle.children(&parent)?),
        Operation::Info { object } => json!(kindle.info(&object)?),
        Operation::Delete { object } => json!(kindle.delete(&object)?),
        Operation::OpenRead { object } => json!({ "size": kindle.open_read(&object)? }),
        Operation::Read { length } => {
            json!(BASE64_STANDARD.encode(kindle.read(length.min(MAX_READ_BYTES) as usize)?))
        }
        Operation::Create { parent, name, size, modified } => {
            json!(kindle.create(&parent, &name, size, &modified)?)
        }
        Operation::Write { data } => {
            let data = BASE64_STANDARD
                .decode(data)
                .map_err(|_| Failure::new(ErrorCode::Failed, "The page sent unreadable data."))?;
            json!(kindle.write(&data)?)
        }
        Operation::Commit => json!(kindle.commit()?),
        Operation::Abort => {
            kindle.abort();
            Value::Null
        }
        Operation::Connect | Operation::Disconnect | Operation::Status { .. } => Value::Null,
    })
}
