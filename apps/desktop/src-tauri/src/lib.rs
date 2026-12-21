mod host;
mod notifications;
mod process;

use host::{LocalHost, Ready, StartupFailure};
use notifications::{NotificationTarget, NotificationTargets, register_windows_aumid};
use std::{
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};
use tauri::{
    AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
    menu::{Menu, MenuItem},
    path::BaseDirectory,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{Color, Cookie, NewWindowResponse},
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

const LOCAL: &str = "product-local";
const SHELL: &str = "desktop-shell";

const LIGHT_BACKGROUND: Color = Color(255, 255, 255, 255);
const DARK_BACKGROUND: Color = Color(10, 10, 10, 255);

fn window_state_flags() -> StateFlags {
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED
}

#[derive(Default)]
struct Desktop {
    host: Mutex<Option<LocalHost>>,
    allowed_origin: Arc<Mutex<Option<Url>>>,
    notification_targets: Mutex<NotificationTargets>,
    exiting: AtomicBool,
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[SHELL])
                .with_state_flags(window_state_flags())
                .build(),
        )
        .manage(Desktop::default())
        .setup(|app| {
            let icon_path = app
                .path()
                .resolve("icon.png", BaseDirectory::Resource)
                .ok();
            register_windows_aumid(icon_path.as_deref());

            let action_app = app.handle().clone();
            let _ = app.notification().on_action(move |event| {
                show(&action_app);
                let state = action_app.state::<Desktop>();
                let target = event.notification().and_then(|notification| {
                    state
                        .notification_targets
                        .lock()
                        .unwrap()
                        .take(notification.id())
                });
                if let Some(target) = target
                    && let Some(host) = state.host.lock().unwrap().as_mut()
                {
                    let _ = host.send_open(&target.host_id, &target.session_id);
                }
            });

            let open = MenuItem::with_id(app, "open", "Open Beluga", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &exit])?;
            TrayIconBuilder::with_id("beluga")
                .icon(
                    app.default_window_icon()
                        .cloned()
                        .ok_or("Missing tray icon.")?,
                )
                .tooltip("Beluga")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show(app),
                    "exit" => exit_desktop(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;

            // Start the local Node Host first at T+0ms while pre-warming a hidden WebView2
            // window in parallel; synchronize navigation on create_main_window completion.
            let (window_ready_tx, window_ready_rx) = mpsc::sync_channel::<()>(1);
            let start_handle = app.handle().clone();
            thread::spawn(move || {
                if let Err(error) = start(&start_handle, &window_ready_rx) {
                    let _ = window_ready_rx.recv();
                    if let Some(window) = start_handle.get_webview_window(LOCAL) {
                        let _ = window.destroy();
                    }
                    show_recovery(&start_handle, error);
                }
            });

            let handle = app.handle().clone();
            let allowed_origin = app.state::<Desktop>().allowed_origin.clone();
            let _ = create_main_window(&handle, allowed_origin);
            let _ = window_ready_tx.send(());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == LOCAL
                && !window.state::<Desktop>().exiting.load(Ordering::Acquire)
            {
                if !window.is_minimized().unwrap_or(false) {
                    let _ = window.app_handle().save_window_state(window_state_flags());
                }
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Unable to start Beluga desktop")
        .run(|_, event| {
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
            }
        });
}

fn start(app: &AppHandle, window_ready: &mpsc::Receiver<()>) -> Result<(), StartupFailure> {
    let node = std::env::current_exe()
        .map_err(|_| StartupFailure::Resources)?
        .with_file_name("beluga-node.exe");
    let entry = app
        .path()
        .resolve("host/dist/host/main.js", BaseDirectory::Resource)
        .map_err(|_| StartupFailure::Resources)?;
    let web = app
        .path()
        .resolve("web", BaseDirectory::Resource)
        .map_err(|_| StartupFailure::Resources)?;
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|_| StartupFailure::Resources)?
        .join("host");
    let notify_app = app.clone();
    let host = LocalHost::start(&node, &entry, &data, &web, move |notif| {
        let state = notify_app.state::<Desktop>();
        if state.exiting.load(Ordering::Acquire) {
            return;
        }
        state.notification_targets.lock().unwrap().insert(
            notif.id,
            NotificationTarget {
                host_id: notif.host_id,
                session_id: notif.session_id,
            },
        );
        let _ = notify_app
            .notification()
            .builder()
            .id(notif.id)
            .title(&notif.title)
            .body(&notif.body)
            .show();
    })?;
    let waiter = host.waiter().map_err(|_| StartupFailure::Process)?;
    let ready = host.ready.clone();
    let state = app.state::<Desktop>();
    {
        let mut owner = state.host.lock().unwrap();
        if state.exiting.load(Ordering::Acquire) {
            return Ok(());
        }
        *owner = Some(host);
    }
    let _ = window_ready.recv();
    if open_local(app, &ready).is_err() {
        if let Some(host) = state.host.lock().unwrap().take() {
            let _ = host.stop();
        }
        return Err(StartupFailure::Window);
    }

    let watch_app = app.clone();
    thread::spawn(move || {
        process::wait(waiter);
        let state = watch_app.state::<Desktop>();
        if !state.exiting.load(Ordering::Acquire) {
            state.host.lock().unwrap().take();
            if let Some(window) = watch_app.get_webview_window(LOCAL) {
                let _ = window.destroy();
            }
            show_recovery(&watch_app, StartupFailure::Process);
        }
    });
    Ok(())
}

fn open_local(app: &AppHandle, ready: &Ready) -> tauri::Result<()> {
    let allowed_origin = app.state::<Desktop>().allowed_origin.clone();
    {
        let mut guard = allowed_origin.lock().unwrap();
        *guard = Some(ready.origin.clone());
    }
    let window = match app.get_webview_window(LOCAL) {
        Some(existing) => existing,
        None => create_main_window(app, allowed_origin)?,
    };
    window.set_cookie(
        Cookie::build((ready.cookie.clone(), ready.token.clone()))
            .domain("127.0.0.1")
            .path("/")
            .http_only(true)
            .same_site(tauri::webview::cookie::SameSite::Strict)
            .build(),
    )?;
    window.navigate(ready.origin.clone())?;
    let _ = window.unminimize();
    window.show()?;
    window.set_focus()
}

fn is_external_http_url(url: &Url, allowed_origin: &Mutex<Option<Url>>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let guard = allowed_origin.lock().unwrap();
    !guard
        .as_ref()
        .is_some_and(|allowed| url.origin() == allowed.origin())
}

fn open_external_url(app: &AppHandle, url: &Url) {
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

fn create_main_window(
    app: &AppHandle,
    allowed_origin: Arc<Mutex<Option<Url>>>,
) -> tauri::Result<WebviewWindow> {
    let blank = Url::parse("about:blank").expect("valid blank URL");
    let nav_origin = allowed_origin.clone();
    let nav_app = app.clone();
    let new_win_origin = allowed_origin;
    let new_win_app = app.clone();

    let window = WebviewWindowBuilder::new(app, LOCAL, WebviewUrl::External(blank.clone()))
        .title("Beluga")
        .inner_size(1280.0, 820.0)
        .min_inner_size(520.0, 600.0)
        .data_directory(app.path().app_local_data_dir()?.join(LOCAL))
        .visible(false)
        .disable_drag_drop_handler()
        .on_document_title_changed(|window, title| {
            let trimmed = title.trim();
            if !trimmed.is_empty() && trimmed != "about:blank" {
                let _ = window.set_title(trimmed);
            }
        })
        .on_navigation(move |url| {
            if url == &blank {
                return true;
            }
            let allowed = {
                let guard = nav_origin.lock().unwrap();
                guard
                    .as_ref()
                    .is_some_and(|origin| url.origin() == origin.origin())
            };
            if allowed {
                return true;
            }
            if is_external_http_url(url, &nav_origin) {
                open_external_url(&nav_app, url);
            }
            false
        })
        .on_new_window(move |url, _| {
            if is_external_http_url(&url, &new_win_origin) {
                open_external_url(&new_win_app, &url);
            }
            NewWindowResponse::Deny
        })
        .build()?;

    let background = match window.theme() {
        Ok(Theme::Dark) => DARK_BACKGROUND,
        _ => LIGHT_BACKGROUND,
    };
    let _ = window.set_background_color(Some(background));
    Ok(window)
}

fn show(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.exiting.load(Ordering::Acquire) {
        return;
    }
    if let Some(window) = app.get_webview_window(LOCAL) {
        if state.allowed_origin.lock().unwrap().is_some() {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        return;
    }
    if let Some(window) = app.get_webview_window(SHELL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn show_recovery(app: &AppHandle, reason: StartupFailure) {
    if app.state::<Desktop>().exiting.load(Ordering::Acquire) {
        return;
    }
    let url = WebviewUrl::App(format!("index.html?reason={}", reason.code()).into());
    let _ = WebviewWindowBuilder::new(app, SHELL, url)
        .title("Beluga")
        .inner_size(520.0, 300.0)
        .build();
}

fn exit_desktop(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.exiting.swap(true, Ordering::AcqRel) {
        return;
    }
    // Persist window geometry (unless minimized off-screen) and hide UI + tray immediately
    // so Exit feels instantaneous while the local Host finishes graceful shutdown in background.
    if app
        .get_webview_window(LOCAL)
        .is_some_and(|w| !w.is_minimized().unwrap_or(false))
    {
        let _ = app.save_window_state(window_state_flags());
    }
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    if let Some(tray) = app.tray_by_id("beluga") {
        let _ = tray.set_visible(false);
    }
    let host = state.host.lock().unwrap().take();
    let app = app.clone();
    thread::spawn(move || {
        let stop = host.map(LocalHost::stop).transpose();
        if let Err(error) = stop {
            let error: io::Error = error;
            eprintln!("Beluga desktop: {error}");
        }
        app.exit(0);
    });
}
