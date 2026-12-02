use crate::PORT;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::time::Duration;

// A listening port alone is not evidence that it is our authenticated server.
pub fn authenticated_launch_url() -> Option<String> {
    let state_dir = std::env::var("AGENTNET_HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .ok()
                .map(|home| PathBuf::from(home).join(".agentnet"))
        })?;
    let value =
        std::fs::read_to_string(state_dir.join("localhost-auth").join(format!("{PORT}.url")))
            .ok()?;
    let value = value.trim();
    let prefix = format!("http://127.0.0.1:{PORT}/#agentnet_session=");
    let token = value.strip_prefix(&prefix)?;
    if token.len() != 64
        || !token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut connection = TcpStream::connect_timeout(
        &(std::net::Ipv4Addr::LOCALHOST, PORT).into(),
        Duration::from_millis(250),
    )
    .ok()?;
    connection
        .set_read_timeout(Some(Duration::from_millis(500)))
        .ok()?;
    connection
        .set_write_timeout(Some(Duration::from_millis(500)))
        .ok()?;
    write!(connection, "GET /session HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").ok()?;
    let mut status = String::new();
    BufReader::new(connection)
        .take(128)
        .read_line(&mut status)
        .ok()?;
    if !status.starts_with("HTTP/1.1 204 ") {
        return None;
    }
    Some(value.to_string())
}
