//! A second launch on Linux, offered to the running copy before the single-instance plugin sees it.
//!
//! The plugin's second copy calls the running one and exits whatever comes of the call. A copy that is closing may
//! have given its name up already, may handle the call after it has read what to reopen, or may end with the call
//! unanswered, and then nothing runs. So a launch ends here only when the running copy has answered and still holds
//! its name: a closing copy gives the name up (the plugin's Exit handler, which runs before the app's) before it reads
//! what to reopen, so an answer from a copy that still has it came in time. Otherwise this process carries on and
//! becomes the app.

use zbus::blocking::Connection;

/// The interface and method that the plugin serves (tauri-plugin-single-instance 2.x, platform_impl/linux.rs).
const INTERFACE: &str = "org.SingleInstance.DBus";
const METHOD: &str = "ExecuteCallback";

/// The name that the plugin claims for the app's identifier, and the path of its object under that name.
fn address(identifier: &str) -> (String, String) {
    let name = format!("{identifier}.SingleInstance");
    let path = format!("/{}", name.replace('.', "/").replace('-', "_"));
    (name, path)
}

/// The connection that holds `name`, by its own name on the bus.
fn owner(bus: &Connection, name: &str) -> Option<String> {
    let reply = bus
        .call_method(Some("org.freedesktop.DBus"), "/org/freedesktop/DBus", Some("org.freedesktop.DBus"), "GetNameOwner", &name)
        .ok()?;
    reply.body().deserialize().ok()
}

/// Whether a running copy has taken the launch, which leaves this process nothing to do.
fn taken(bus: &Connection, identifier: &str, argv: &[String], cwd: &str) -> bool {
    let (name, path) = address(identifier);
    let Some(running) = owner(bus, &name) else {
        return false;
    };
    let answered = bus.call_method(Some(running.as_str()), path.as_str(), Some(INTERFACE), METHOD, &(argv, cwd)).is_ok();
    answered && owner(bus, &name) == Some(running)
}

/// Offers this process's launch to a copy that is already running. True when it was taken.
pub fn hand_over(identifier: &str) -> bool {
    let Ok(bus) = Connection::session() else {
        return false;
    };
    let argv: Vec<String> = std::env::args_os().map(|arg| arg.to_string_lossy().into_owned()).collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    let taken = taken(&bus, identifier, &argv, &cwd.to_string_lossy());
    if taken {
        eprintln!("Ancilla is already running and has taken this launch.");
    }
    taken
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::thread::JoinHandle;
    use zbus::blocking::{connection::Builder, MessageIterator};

    const NAME: &str = "app.ancilla.desktop.SingleInstance";

    /// A session bus of the test's own.
    struct Bus {
        daemon: Child,
        address: String,
    }

    impl Bus {
        fn start() -> Bus {
            let mut daemon = Command::new("dbus-daemon")
                .args(["--session", "--nofork", "--print-address=1"])
                .stdout(Stdio::piped())
                .spawn()
                .expect("dbus-daemon is not on the PATH: this test needs it for a bus of its own");
            let mut address = String::new();
            BufReader::new(daemon.stdout.take().unwrap()).read_line(&mut address).unwrap();
            Bus { daemon, address: address.trim().to_string() }
        }

        fn connect(&self) -> Connection {
            Builder::address(self.address.as_str()).unwrap().build().unwrap()
        }
    }

    impl Drop for Bus {
        fn drop(&mut self) {
            let _ = self.daemon.kill();
            let _ = self.daemon.wait();
        }
    }

    /// What the running copy does with the call of a second launch.
    #[derive(Clone, Copy)]
    enum Does {
        Answers,
        /// A closing copy that handles the call late: it has given its name up before it answers.
        GivesUpItsNameFirst,
        /// A closing copy that ends with the call unanswered.
        Ends,
    }

    /// A copy that holds the name and takes one call, as the plugin serves it. Gives back its connection, which keeps
    /// the name while it lives, and what the call carried.
    fn running_copy(bus: &Bus, does: Does) -> JoinHandle<(Option<Connection>, Vec<String>, String)> {
        let copy = bus.connect();
        copy.request_name(NAME).unwrap();
        let mut messages = MessageIterator::from(&copy);
        std::thread::spawn(move || {
            let call = messages
                .find_map(|message| message.ok().filter(|m| m.header().member().is_some_and(|member| member.as_str() == METHOD)))
                .unwrap();
            let header = call.header();
            assert_eq!(header.path().unwrap().as_str(), "/app/ancilla/desktop/SingleInstance");
            assert_eq!(header.interface().unwrap().as_str(), INTERFACE);
            let (argv, cwd): (Vec<String>, String) = call.body().deserialize().unwrap();
            drop(messages);
            let kept = match does {
                Does::Answers => {
                    copy.reply(&header, &()).unwrap();
                    Some(copy)
                }
                Does::GivesUpItsNameFirst => {
                    copy.release_name(NAME).unwrap();
                    copy.reply(&header, &()).unwrap();
                    Some(copy)
                }
                Does::Ends => {
                    copy.close().unwrap();
                    None
                }
            };
            (kept, argv, cwd)
        })
    }

    #[test]
    fn a_launch_ends_only_when_the_running_copy_answers_and_still_holds_its_name() {
        let bus = Bus::start();
        let argv = vec!["/usr/bin/ancilla".to_string(), "--hud".to_string()];
        let offer = || taken(&bus.connect(), "app.ancilla.desktop", &argv, "/tmp");

        assert!(!offer(), "nothing is running: this process starts");

        let call = running_copy(&bus, Does::Answers);
        assert!(offer());
        let (copy, seen_argv, seen_cwd) = call.join().unwrap();
        assert_eq!((seen_argv, seen_cwd.as_str()), (argv.clone(), "/tmp"));
        copy.unwrap().release_name(NAME).unwrap();

        // The two ways in which a closing copy lost a launch.
        let call = running_copy(&bus, Does::GivesUpItsNameFirst);
        assert!(!offer(), "it may have read what to reopen before this answer");
        drop(call.join().unwrap());

        let call = running_copy(&bus, Does::Ends);
        assert!(!offer(), "it is gone, and the call was never answered");
        drop(call.join().unwrap());
    }
}
