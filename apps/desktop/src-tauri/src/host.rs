use crate::process::{self, HostProcess};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, BufRead, BufReader, Write},
    os::windows::io::OwnedHandle,
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::Url;

pub struct LocalHost {
    pub ready: Ready,
    process: HostProcess,
}

#[derive(Clone, Deserialize)]
pub struct Ready {
    pub origin: Url,
    pub cookie: String,
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostNotification {
    pub id: i32,
    pub title: String,
    pub body: String,
    pub host_id: String,
    pub session_id: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Message {
    Ready(Ready),
    Failed { stage: StartupFailure },
    Notify(HostNotification),
    Stopped,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenCommand<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    host_id: &'a str,
    session_id: &'a str,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StartupFailure {
    Listener,
    Resources,
    Process,
    Timeout,
    Window,
}

impl StartupFailure {
    pub fn code(self) -> &'static str {
        match self {
            Self::Listener => "listener",
            Self::Resources => "resources",
            Self::Process => "process",
            Self::Timeout => "timeout",
            Self::Window => "window",
        }
    }
}

impl LocalHost {
    pub fn start(
        node: &Path,
        entry: &Path,
        data: &Path,
        web: &Path,
        on_notify: impl Fn(HostNotification) + Send + 'static,
    ) -> Result<Self, StartupFailure> {
        let (mut process, output, mut diagnostics) =
            process::spawn(node, entry, data, web).map_err(|_| StartupFailure::Process)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        thread::spawn(move || {
            // Stdout contains the local session credential. Never log or replay it.
            let mut sender = Some(sender);
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                match serde_json::from_str::<Message>(&line) {
                    Ok(Message::Ready(ready)) => {
                        if let Some(sender) = sender.take() {
                            let _ = sender.send(Ok(ready));
                        }
                    }
                    Ok(Message::Failed { stage }) => {
                        if let Some(sender) = sender.take() {
                            let _ = sender.send(Err(stage));
                        }
                    }
                    Ok(Message::Notify(notification)) => {
                        on_notify(notification);
                    }
                    Ok(Message::Stopped) | Err(_) => continue,
                }
            }
        });
        thread::spawn(move || {
            let _ = io::copy(&mut diagnostics, &mut io::sink());
        });
        writeln!(process.input, "start").map_err(|_| StartupFailure::Process)?;
        let ready =
            receiver
                .recv_timeout(Duration::from_secs(20))
                .map_err(|error| match error {
                    mpsc::RecvTimeoutError::Timeout => StartupFailure::Timeout,
                    mpsc::RecvTimeoutError::Disconnected => StartupFailure::Process,
                })??;
        if !ready.valid() {
            return Err(StartupFailure::Process);
        }
        Ok(Self { ready, process })
    }

    pub fn waiter(&self) -> io::Result<OwnedHandle> {
        self.process.waiter()
    }

    pub fn send_open(&mut self, host_id: &str, session_id: &str) -> io::Result<()> {
        let payload = serde_json::to_string(&OpenCommand {
            kind: "open",
            host_id,
            session_id,
        })
        .map_err(io::Error::other)?;
        writeln!(self.process.input, "{payload}")
    }

    pub fn stop(mut self) -> io::Result<()> {
        let _ = writeln!(self.process.input, "shutdown");
        let _ = self.process.wait_exit(Duration::from_secs(3));
        if self.process.tree_running()? {
            self.process.terminate_tree()?;
            let deadline = Instant::now() + Duration::from_secs(2);
            while self.process.tree_running()? {
                if Instant::now() >= deadline {
                    return Err(io::Error::other(
                        "The local Host did not exit after termination.",
                    ));
                }
                thread::sleep(Duration::from_millis(20));
            }
        }
        Ok(())
    }
}

impl Ready {
    fn valid(&self) -> bool {
        self.origin.scheme() == "http"
            && self.origin.host_str() == Some("127.0.0.1")
            && self.origin.port().is_some()
            && self.origin.username().is_empty()
            && self.origin.password().is_none()
            && self.origin.path() == "/"
            && self.origin.query().is_none()
            && self.origin.fragment().is_none()
            && self.cookie == "beluga_desktop_session"
            && self.token.len() == 43
            && self
                .token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_notify_message_and_serializes_open_command() {
        let parsed: Message = serde_json::from_str(
            r#"{"type":"notify","id":7,"title":"Chat","body":"Response ready","hostId":"local","sessionId":"s-1"}"#,
        )
        .expect("valid notify json");
        match parsed {
            Message::Notify(notif) => {
                assert_eq!(
                    notif,
                    HostNotification {
                        id: 7,
                        title: "Chat".into(),
                        body: "Response ready".into(),
                        host_id: "local".into(),
                        session_id: "s-1".into(),
                    }
                );
            }
            _ => panic!("expected notify variant"),
        }

        let command = serde_json::to_string(&OpenCommand {
            kind: "open",
            host_id: "remote-1",
            session_id: "sess-9",
        })
        .expect("valid open json");
        assert_eq!(
            command,
            r#"{"type":"open","hostId":"remote-1","sessionId":"sess-9"}"#
        );
    }
}
