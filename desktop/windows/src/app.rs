//! The window: ShelfSend's own page, or the form that asks where it is.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::sync::Arc;

use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use serde::Deserialize;
use serde_json::{json, Value};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::platform::windows::{IconExtWindows, WindowExtWindows};
use tao::window::{Icon, Window, WindowBuilder};
use windows::core::{w, HSTRING};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, SW_SHOWNORMAL};
use wry::{
    NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows,
};

use crate::files::{self, log};
use crate::protocol::{deliver, reply, Operation, Request};
use crate::server;
use crate::worker::{self, Job};

const TITLE: &str = "ShelfSend";
const BRIDGE: &str = include_str!("../generated/bridge.js");
const SETUP_PAGE: &str = include_str!("setup.html");
const WEBVIEW2_DOWNLOAD: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

enum UserEvent {
    ToPage(Value),
    Title(String),
    SetServer(String),
    Menu(String),
}

/// What the setup form sends.
#[derive(Deserialize)]
struct SetupForm {
    address: String,
}

pub fn run() {
    files::start_log();
    if wry::webview_version().is_err() {
        log("The WebView2 Runtime is missing");
        show_error(
            "ShelfSend needs the Microsoft Edge WebView2 Runtime. Its download page opens next. \
             Install it, then start ShelfSend again.",
        );
        open_outside(WEBVIEW2_DOWNLOAD);
        return;
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let to_page = proxy.clone();
    let jobs = worker::start(move |message| {
        let _ = to_page.send_event(UserEvent::ToPage(message));
    });

    let window = match build_window(&event_loop) {
        Ok(window) => window,
        Err(error) => return fail("ShelfSend couldn't open its window", &error),
    };
    let menu = match build_menu(&window) {
        Ok(menu) => menu,
        Err(error) => return fail("ShelfSend couldn't create its menu", &*error),
    };
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::Menu(event.id.0));
    })));

    let context = Rc::new(RefCell::new(WebContext::new(Some(files::browser_data()))));
    let show = move |window: &Window, origin: Option<&str>, message: &str| {
        let mut context = context.borrow_mut();
        let view = match origin {
            Some(origin) => library_view(window, &mut context, origin, &proxy, &jobs),
            None => setup_view(window, &mut context, message, &proxy),
        };
        view.inspect_err(|error| fail("ShelfSend couldn't show its page", error)).ok()
    };

    let mut origin = files::saved_server();
    let mut view = show(&window, origin.as_deref(), "");
    if view.is_none() {
        return;
    }

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        // The menu bar lives as long as the window.
        let _ = &menu;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::ToPage(message)) => {
                if let Some(view) = &view {
                    if let Err(error) = view.evaluate_script(&deliver(&message)) {
                        log(&format!("Couldn't answer the page: {error}"));
                    }
                }
            }
            Event::UserEvent(UserEvent::Title(status)) => window.set_title(&if status.is_empty() {
                TITLE.to_owned()
            } else {
                format!("{TITLE} – {status}")
            }),
            Event::UserEvent(UserEvent::SetServer(address)) => {
                match server::parse_address(&address) {
                    Ok(new_origin) => {
                        if let Err(error) = files::save_server(&new_origin) {
                            log(&format!("Couldn't save the server address: {error}"));
                        }
                        origin = Some(new_origin);
                        view = None;
                        view = show(&window, origin.as_deref(), "");
                    }
                    Err(problem) => {
                        if let Some(view) = &view {
                            let _ =
                                view.evaluate_script(&format!("showProblem({})", json!(problem)));
                        }
                    }
                }
            }
            Event::UserEvent(UserEvent::Menu(id)) => match id.as_str() {
                "reload" => {
                    // Also the way back from the address form without changing it.
                    if origin.is_some() {
                        view = None;
                        view = show(&window, origin.as_deref(), "");
                        window.set_title(TITLE);
                    }
                }
                "server" => {
                    let current = origin.clone().unwrap_or_default();
                    view = None;
                    view = show(&window, None, &current);
                    window.set_title(TITLE);
                }
                "log" => open_outside(&files::log_file().to_string_lossy()),
                "exit" => *control_flow = ControlFlow::Exit,
                _ => {}
            },
            _ => {}
        }
    });
}

fn build_window(
    event_loop: &EventLoopWindowTarget<UserEvent>,
) -> Result<Window, tao::error::OsError> {
    WindowBuilder::new()
        .with_title(TITLE)
        .with_inner_size(LogicalSize::new(1280.0, 860.0))
        .with_min_inner_size(LogicalSize::new(480.0, 480.0))
        // The icon that build.rs puts in the program file.
        .with_window_icon(Icon::from_resource(1, None).ok())
        .build(event_loop)
}

fn build_menu(window: &Window) -> Result<Menu, Box<dyn std::error::Error>> {
    let menu = Menu::new();
    menu.append(&Submenu::with_items(
        "&ShelfSend",
        true,
        &[
            &MenuItem::with_id("reload", "&Reload library", true, None),
            &MenuItem::with_id("server", "&Change server…", true, None),
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id("log", "Open &log", true, None),
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id("exit", "E&xit", true, None),
        ],
    )?)?;
    unsafe { menu.init_for_hwnd(window.hwnd())? };
    Ok(menu)
}

fn base_view(context: &mut WebContext) -> WebViewBuilder<'_> {
    WebViewBuilder::new_with_web_context(context)
        // wry's own default also turns SmartScreen off, which this app keeps.
        .with_additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI")
        .with_new_window_req_handler(|address, _| {
            if address.starts_with("https://") || address.starts_with("http://") {
                open_outside(&address);
            }
            NewWindowResponse::Deny
        })
}

/// The user's ShelfSend server, with the Kindle bridge added to its page.
fn library_view(
    window: &Window,
    context: &mut WebContext,
    origin: &str,
    proxy: &EventLoopProxy<UserEvent>,
    jobs: &Sender<Job>,
) -> wry::Result<WebView> {
    let allowed = origin.to_owned();
    let proxy = proxy.clone();
    let requests = jobs.clone();
    let resets = jobs.clone();
    base_view(context)
        .with_initialization_script(format!(
            "Object.defineProperty(window, '__SHELFSEND_ORIGIN__', {{ value: {} }});\n{BRIDGE}",
            json!(origin)
        ))
        .with_ipc_handler(move |message| {
            // Sign-in pages may load here too, but only ShelfSend itself may
            // reach the Kindle.
            if !server::has_origin(&message.uri().to_string(), &allowed) {
                log("Ignored a message from a page that isn't the ShelfSend server");
                return;
            }
            match serde_json::from_str::<Request>(message.body()) {
                Ok(Request { id, operation: Operation::Status { text } }) => {
                    let _ = proxy.send_event(UserEvent::Title(text));
                    let _ = proxy.send_event(UserEvent::ToPage(reply(id, Ok(Value::Null))));
                }
                Ok(request) => {
                    let _ = requests.send(Job::Page(request));
                }
                Err(error) => log(&format!("Ignored an unreadable message: {error}")),
            }
        })
        .with_on_page_load_handler(move |event, _| {
            if matches!(event, PageLoadEvent::Started) {
                let _ = resets.send(Job::Reset);
            }
        })
        .with_url(origin)
        .build(window)
}

fn setup_view(
    window: &Window,
    context: &mut WebContext,
    current: &str,
    proxy: &EventLoopProxy<UserEvent>,
) -> wry::Result<WebView> {
    let proxy = proxy.clone();
    base_view(context)
        .with_initialization_script(format!("window.currentServer = {};", json!(current)))
        .with_ipc_handler(move |message| {
            if let Ok(form) = serde_json::from_str::<SetupForm>(message.body()) {
                let _ = proxy.send_event(UserEvent::SetServer(form.address));
            }
        })
        .with_html(SETUP_PAGE)
        .build(window)
}

fn open_outside(target: &str) {
    unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(target), None, None, SW_SHOWNORMAL) };
}

fn show_error(message: &str) {
    unsafe {
        MessageBoxW(None, &HSTRING::from(message), &HSTRING::from(TITLE), MB_OK | MB_ICONERROR)
    };
}

fn fail(what: &str, error: &dyn std::fmt::Display) {
    log(&format!("{what}: {error}"));
    show_error(&format!("{what}: {error}"));
}
