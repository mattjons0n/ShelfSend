//! Reaches the Kindle through Windows Portable Devices (WPD), the same system
//! File Explorer uses. No driver change is needed, and nothing is locked out.

use std::ffi::c_void;
use std::mem::ManuallyDrop;

use windows::core::{Interface, GUID, HRESULT, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Devices::PortableDevices::*;
use windows::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_DISK_FULL, ERROR_FILE_NOT_FOUND, ERROR_NOT_FOUND,
    ERROR_PATH_NOT_FOUND, E_ACCESSDENIED, PROPERTYKEY, STG_E_ACCESSDENIED, STG_E_MEDIUMFULL,
};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoTaskMemFree, IStream, CLSCTX_INPROC_SERVER, STGC_DEFAULT, STGM_READ,
};
use windows::Win32::System::Variant::{VARENUM, VT_DATE, VT_LPWSTR};
use windows::Win32::UI::Shell::SHStrDupW;

use crate::dates;
use crate::protocol::{kindle_usb_ids, Device, ErrorCode, Failure, Object, Storage};

const CLIENT_NAME: &str = "ShelfSend";
/// `SECURITY_IMPERSONATION`, which WPD drivers need to act for this user.
const IMPERSONATION: u32 = 2 << 16;
const FALLBACK_TRANSFER_BYTES: usize = 256 * 1024;

type Answer<T> = Result<T, Failure>;

struct Reader {
    stream: IStream,
    chunk: usize,
}

struct Writer {
    stream: IPortableDeviceDataStream,
    chunk: usize,
}

pub struct Kindle {
    path: HSTRING,
    device: IPortableDevice,
    content: IPortableDeviceContent,
    properties: IPortableDeviceProperties,
    resources: IPortableDeviceResources,
    object_keys: IPortableDeviceKeyCollection,
    reader: Option<Reader>,
    writer: Option<Writer>,
}

impl Kindle {
    pub fn connect() -> Answer<(Self, Device)> {
        let mut found: Vec<_> = device_paths()
            .map_err(|error| failure("list the connected devices", &error))?
            .into_iter()
            .filter_map(|path| kindle_usb_ids(&path).map(|ids| (path, ids)))
            .collect();
        if found.len() > 1 {
            return Err(Failure::new(
                ErrorCode::SeveralKindles,
                "More than one Kindle is connected. Unplug all but one, then try again.",
            ));
        }
        let Some((path, (vendor_id, product_id))) = found.pop() else {
            return Err(Failure::new(
                ErrorCode::NoKindle,
                "Windows doesn't see a Kindle. Plug it in with a data cable, unlock it, \
                 and check that it appears in File Explorer.",
            ));
        };
        let kindle =
            Self::open(HSTRING::from(path)).map_err(|error| failure("open the Kindle", &error))?;
        let device = kindle
            .describe(vendor_id, product_id)
            .map_err(|error| failure("read the Kindle's details", &error))?;
        Ok((kindle, device))
    }

    fn open(path: HSTRING) -> windows::core::Result<Self> {
        unsafe {
            let client = new_values()?;
            client.SetStringValue(&WPD_CLIENT_NAME, &HSTRING::from(CLIENT_NAME))?;
            client.SetUnsignedIntegerValue(&WPD_CLIENT_MAJOR_VERSION, 1)?;
            client.SetUnsignedIntegerValue(&WPD_CLIENT_MINOR_VERSION, 0)?;
            client.SetUnsignedIntegerValue(&WPD_CLIENT_REVISION, 0)?;
            client
                .SetUnsignedIntegerValue(&WPD_CLIENT_SECURITY_QUALITY_OF_SERVICE, IMPERSONATION)?;
            let device: IPortableDevice =
                CoCreateInstance(&PortableDeviceFTM, None, CLSCTX_INPROC_SERVER)?;
            device.Open(&path, &client)?;
            let content = device.Content()?;
            let properties = content.Properties()?;
            let resources = content.Transfer()?;
            let object_keys = keys(&[
                WPD_OBJECT_PARENT_ID,
                WPD_OBJECT_NAME,
                WPD_OBJECT_ORIGINAL_FILE_NAME,
                WPD_OBJECT_CONTENT_TYPE,
                WPD_OBJECT_FORMAT,
                WPD_OBJECT_SIZE,
                WPD_OBJECT_DATE_MODIFIED,
                WPD_OBJECT_CAN_DELETE,
            ])?;
            Ok(Self {
                path,
                device,
                content,
                properties,
                resources,
                object_keys,
                reader: None,
                writer: None,
            })
        }
    }

    fn describe(&self, vendor_id: u16, product_id: u16) -> windows::core::Result<Device> {
        let values = unsafe {
            self.properties.GetValues(
                WPD_DEVICE_OBJECT_ID,
                &keys(&[
                    WPD_DEVICE_MANUFACTURER,
                    WPD_DEVICE_MODEL,
                    WPD_DEVICE_FIRMWARE_VERSION,
                    WPD_DEVICE_SERIAL_NUMBER,
                ])?,
            )?
        };
        let text = |key| string(&values, &key).unwrap_or_default();
        Ok(Device {
            vendor_id,
            product_id,
            manufacturer: text(WPD_DEVICE_MANUFACTURER),
            model: text(WPD_DEVICE_MODEL),
            firmware: text(WPD_DEVICE_FIRMWARE_VERSION),
            serial_number: text(WPD_DEVICE_SERIAL_NUMBER),
        })
    }

    /// Whether Windows still lists the device.
    pub fn is_present(&self) -> bool {
        let path = self.path.to_string();
        // If Windows can't say, a later operation will report the real problem.
        device_paths().map_or(true, |paths| {
            paths.iter().any(|candidate| candidate.eq_ignore_ascii_case(&path))
        })
    }

    pub fn storages(&self) -> Answer<Vec<Storage>> {
        self.read_storages().map_err(|error| failure("read the Kindle's storage", &error))
    }

    fn read_storages(&self) -> windows::core::Result<Vec<Storage>> {
        unsafe {
            let ids = self
                .device
                .Capabilities()?
                .GetFunctionalObjects(&WPD_FUNCTIONAL_CATEGORY_STORAGE)?;
            let wanted = keys(&[
                WPD_STORAGE_DESCRIPTION,
                WPD_STORAGE_CAPACITY,
                WPD_STORAGE_FREE_SPACE_IN_BYTES,
                WPD_STORAGE_ACCESS_CAPABILITY,
            ])?;
            let mut count = 0u32;
            ids.GetCount(&raw mut count)?;
            let mut storages = Vec::new();
            for index in 0..count {
                let mut item = PROPVARIANT::default();
                ids.GetAt(index, &raw mut item)?;
                let Some(id) = variant_string(&item) else { continue };
                let values = self.properties.GetValues(&HSTRING::from(&id), &wanted)?;
                storages.push(Storage {
                    id,
                    description: string(&values, &WPD_STORAGE_DESCRIPTION).unwrap_or_default(),
                    capacity: values
                        .GetUnsignedLargeIntegerValue(&WPD_STORAGE_CAPACITY)
                        .unwrap_or(0),
                    free: values
                        .GetUnsignedLargeIntegerValue(&WPD_STORAGE_FREE_SPACE_IN_BYTES)
                        .unwrap_or(0),
                    writable: values
                        .GetUnsignedIntegerValue(&WPD_STORAGE_ACCESS_CAPABILITY)
                        .map_or(true, |access| access == 0),
                });
            }
            Ok(storages)
        }
    }

    pub fn children(&self, parent: &str) -> Answer<Vec<String>> {
        self.list(parent).map_err(|error| failure("list a folder on the Kindle", &error))
    }

    fn list(&self, parent: &str) -> windows::core::Result<Vec<String>> {
        let mut ids = Vec::new();
        unsafe {
            let objects = self.content.EnumObjects(0, &HSTRING::from(parent), None)?;
            loop {
                let mut batch = [PWSTR::null(); 64];
                let mut fetched = 0u32;
                let result = objects.Next(&mut batch, &mut fetched);
                ids.extend(batch[..fetched as usize].iter().map(|id| take_string(*id)));
                result.ok()?;
                // S_FALSE means that this batch was the last one.
                if result != HRESULT(0) || fetched == 0 {
                    return Ok(ids);
                }
            }
        }
    }

    pub fn info(&self, id: &str) -> Answer<Object> {
        let values = unsafe { self.properties.GetValues(&HSTRING::from(id), &self.object_keys) }
            .map_err(|error| failure("read a file's details", &error))?;
        let name = string(&values, &WPD_OBJECT_ORIGINAL_FILE_NAME)
            .or_else(|| string(&values, &WPD_OBJECT_NAME))
            .ok_or_else(|| Failure::new(ErrorCode::NotFound, "The Kindle gave no file name."))?;
        unsafe {
            let folder = values
                .GetGuidValue(&WPD_OBJECT_CONTENT_TYPE)
                .is_ok_and(|kind| kind == WPD_CONTENT_TYPE_FOLDER);
            Ok(Object {
                id: id.to_owned(),
                parent_id: string(&values, &WPD_OBJECT_PARENT_ID).unwrap_or_default(),
                name,
                folder,
                format: values
                    .GetGuidValue(&WPD_OBJECT_FORMAT)
                    .map_or(0x3000, |format| mtp_format(&format)),
                size: values.GetUnsignedLargeIntegerValue(&WPD_OBJECT_SIZE).unwrap_or(0),
                modified: values
                    .GetValue(&WPD_OBJECT_DATE_MODIFIED)
                    .ok()
                    .and_then(|value| variant_date(&value))
                    .map(dates::mtp_from_variant)
                    .unwrap_or_default(),
                is_protected: values
                    .GetBoolValue(&WPD_OBJECT_CAN_DELETE)
                    .is_ok_and(|can_delete| !can_delete.as_bool()),
            })
        }
    }

    pub fn delete(&self, id: &str) -> Answer<()> {
        let deleted = unsafe {
            (|| {
                let ids: IPortableDevicePropVariantCollection = CoCreateInstance(
                    &PortableDevicePropVariantCollection,
                    None,
                    CLSCTX_INPROC_SERVER,
                )?;
                ids.Add(&string_variant(id)?)?;
                self.content.Delete(
                    PORTABLE_DEVICE_DELETE_NO_RECURSION.0 as u32,
                    &ids,
                    std::ptr::null_mut(),
                )
            })()
        };
        deleted.map_err(|error: windows::core::Error| failure("delete a file", &error))
    }

    /// Opens a file for `read` and returns its size.
    pub fn open_read(&mut self, id: &str) -> Answer<u64> {
        self.abort();
        let size = self.info(id)?.size;
        let mut chunk = 0u32;
        let mut stream = None;
        unsafe {
            self.resources.GetStream(
                &HSTRING::from(id),
                &WPD_RESOURCE_DEFAULT,
                STGM_READ.0,
                &mut chunk,
                &mut stream,
            )
        }
        .map_err(|error| failure("open a file on the Kindle", &error))?;
        let stream = stream
            .ok_or_else(|| Failure::new(ErrorCode::Failed, "Windows returned no file to read."))?;
        self.reader = Some(Reader { stream, chunk: transfer_size(chunk) });
        Ok(size)
    }

    /// Reads up to `length` bytes; an empty answer is the end of the file.
    pub fn read(&mut self, length: usize) -> Answer<Vec<u8>> {
        let reader = self
            .reader
            .as_ref()
            .ok_or_else(|| Failure::new(ErrorCode::Failed, "No file is open for reading."))?;
        let mut data = vec![0u8; length];
        let mut filled = 0;
        while filled < length {
            let wanted = reader.chunk.min(length - filled);
            let mut received = 0u32;
            unsafe {
                reader.stream.Read(
                    data[filled..].as_mut_ptr().cast::<c_void>(),
                    wanted as u32,
                    Some(&mut received),
                )
            }
            .ok()
            .map_err(|error| failure("read a file from the Kindle", &error))?;
            if received == 0 {
                break;
            }
            filled += received as usize;
        }
        data.truncate(filled);
        Ok(data)
    }

    pub fn create(&mut self, parent: &str, name: &str, size: u64, modified: &str) -> Answer<()> {
        self.abort();
        self.writer = Some(
            self.open_writer(parent, name, size, modified)
                .map_err(|error| failure("create a file on the Kindle", &error))?,
        );
        Ok(())
    }

    fn open_writer(
        &self,
        parent: &str,
        name: &str,
        size: u64,
        modified: &str,
    ) -> windows::core::Result<Writer> {
        unsafe {
            let values = new_values()?;
            let name = HSTRING::from(name);
            values.SetStringValue(&WPD_OBJECT_PARENT_ID, &HSTRING::from(parent))?;
            values.SetStringValue(&WPD_OBJECT_NAME, &name)?;
            values.SetStringValue(&WPD_OBJECT_ORIGINAL_FILE_NAME, &name)?;
            values.SetGuidValue(&WPD_OBJECT_CONTENT_TYPE, &WPD_CONTENT_TYPE_GENERIC_FILE)?;
            values.SetGuidValue(&WPD_OBJECT_FORMAT, &WPD_OBJECT_FORMAT_UNSPECIFIED)?;
            values.SetUnsignedLargeIntegerValue(&WPD_OBJECT_SIZE, size)?;
            if let Some(date) = dates::variant_from_mtp(modified) {
                let date = variant(VT_DATE, PROPVARIANT_0_0_0 { date });
                values.SetValue(&WPD_OBJECT_DATE_CREATED, &date)?;
                values.SetValue(&WPD_OBJECT_DATE_MODIFIED, &date)?;
            }
            let mut stream = None;
            let mut chunk = 0u32;
            self.content.CreateObjectWithPropertiesAndData(
                &values,
                &mut stream,
                &mut chunk,
                std::ptr::null_mut(),
            )?;
            let stream: IStream = stream
                .ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_POINTER))?;
            Ok(Writer { stream: stream.cast()?, chunk: transfer_size(chunk) })
        }
    }

    pub fn write(&mut self, data: &[u8]) -> Answer<()> {
        let writer = self.writer.as_ref().ok_or_else(no_open_upload)?;
        for part in data.chunks(writer.chunk) {
            let mut written = 0u32;
            unsafe {
                writer.stream.Write(
                    part.as_ptr().cast::<c_void>(),
                    part.len() as u32,
                    Some(&mut written),
                )
            }
            .ok()
            .map_err(|error| failure("write to the Kindle", &error))?;
            if written as usize != part.len() {
                return Err(Failure::new(ErrorCode::Failed, "The Kindle stopped accepting data."));
            }
        }
        Ok(())
    }

    /// Finishes the new file and returns its object ID.
    pub fn commit(&mut self) -> Answer<String> {
        let writer = self.writer.as_ref().ok_or_else(no_open_upload)?;
        let id = unsafe {
            writer
                .stream
                .Commit(STGC_DEFAULT)
                .and_then(|()| writer.stream.GetObjectID())
                .map(|id| take_string(id))
        }
        .map_err(|error| failure("finish a file on the Kindle", &error))?;
        self.writer = None;
        Ok(id)
    }

    /// Drops an open stream. An unfinished upload is discarded.
    pub fn abort(&mut self) {
        self.reader = None;
        if let Some(writer) = self.writer.take() {
            let _ = unsafe { writer.stream.Revert() };
        }
    }
}

impl Drop for Kindle {
    fn drop(&mut self) {
        self.abort();
        let _ = unsafe { self.device.Close() };
    }
}

fn no_open_upload() -> Failure {
    Failure::new(ErrorCode::Failed, "No file is open for writing.")
}

fn transfer_size(optimal: u32) -> usize {
    match optimal as usize {
        0 => FALLBACK_TRANSFER_BYTES,
        size => size,
    }
}

fn device_paths() -> windows::core::Result<Vec<String>> {
    unsafe {
        let manager: IPortableDeviceManager =
            CoCreateInstance(&PortableDeviceManager, None, CLSCTX_INPROC_SERVER)?;
        manager.RefreshDeviceList()?;
        let mut count = 0u32;
        manager.GetDevices(std::ptr::null_mut(), &mut count)?;
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut paths = vec![PWSTR::null(); count as usize];
        manager.GetDevices(paths.as_mut_ptr(), &mut count)?;
        Ok(paths
            .into_iter()
            .map(|path| take_string(path))
            .filter(|path| !path.is_empty())
            .collect())
    }
}

fn new_values() -> windows::core::Result<IPortableDeviceValues> {
    unsafe { CoCreateInstance(&PortableDeviceValues, None, CLSCTX_INPROC_SERVER) }
}

fn keys(keys: &[PROPERTYKEY]) -> windows::core::Result<IPortableDeviceKeyCollection> {
    unsafe {
        let collection: IPortableDeviceKeyCollection =
            CoCreateInstance(&PortableDeviceKeyCollection, None, CLSCTX_INPROC_SERVER)?;
        for key in keys {
            collection.Add(key)?;
        }
        Ok(collection)
    }
}

fn string(values: &IPortableDeviceValues, key: &PROPERTYKEY) -> Option<String> {
    let text = unsafe { take_string(values.GetStringValue(key).ok()?) };
    (!text.is_empty()).then_some(text)
}

/// Copies a string that Windows allocated for the caller, then frees it.
unsafe fn take_string(text: PWSTR) -> String {
    if text.is_null() {
        return String::new();
    }
    unsafe {
        let copy = String::from_utf16_lossy(text.as_wide());
        CoTaskMemFree(Some(text.as_ptr().cast()));
        copy
    }
}

fn variant(kind: VARENUM, value: PROPVARIANT_0_0_0) -> PROPVARIANT {
    PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: kind,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: value,
            }),
        },
    }
}

/// WPD wants object IDs as `VT_LPWSTR`. Dropping the result frees the copy.
fn string_variant(text: &str) -> windows::core::Result<PROPVARIANT> {
    let text = unsafe { SHStrDupW(PCWSTR(HSTRING::from(text).as_ptr()))? };
    Ok(variant(VT_LPWSTR, PROPVARIANT_0_0_0 { pwszVal: text }))
}

fn variant_string(value: &PROPVARIANT) -> Option<String> {
    unsafe {
        let inner = &value.Anonymous.Anonymous;
        (inner.vt == VT_LPWSTR && !inner.Anonymous.pwszVal.is_null())
            .then(|| String::from_utf16_lossy(inner.Anonymous.pwszVal.as_wide()))
    }
}

fn variant_date(value: &PROPVARIANT) -> Option<f64> {
    unsafe {
        let inner = &value.Anonymous.Anonymous;
        (inner.vt == VT_DATE).then(|| inner.Anonymous.date)
    }
}

/// WPD keeps the MTP format code in the top half of the format GUID.
fn mtp_format(format: &GUID) -> u16 {
    let expected = GUID { data1: format.data1, ..WPD_OBJECT_FORMAT_UNSPECIFIED };
    if *format == expected && format.data1 & 0xffff == 0 {
        (format.data1 >> 16) as u16
    } else {
        0x3000
    }
}

fn failure(action: &str, error: &windows::core::Error) -> Failure {
    let code = error.code();
    let is = |candidates: &[HRESULT]| candidates.contains(&code);
    let kind = if is(&[E_ACCESSDENIED, STG_E_ACCESSDENIED, ERROR_ACCESS_DENIED.to_hresult()]) {
        ErrorCode::AccessDenied
    } else if is(&[STG_E_MEDIUMFULL, ERROR_DISK_FULL.to_hresult()]) {
        ErrorCode::StorageFull
    } else if is(&[
        ERROR_NOT_FOUND.to_hresult(),
        ERROR_FILE_NOT_FOUND.to_hresult(),
        ERROR_PATH_NOT_FOUND.to_hresult(),
    ]) {
        ErrorCode::NotFound
    } else {
        ErrorCode::Failed
    };
    Failure::new(
        kind,
        format!("Windows could not {action}: {} (0x{:08X})", error.message().trim(), code.0),
    )
}
