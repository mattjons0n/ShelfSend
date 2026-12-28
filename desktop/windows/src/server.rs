//! The ShelfSend server address the user enters.

use url::{Host, Url};

/// Turns what the user typed into the server's origin, such as
/// `https://books.example.com`.
pub fn parse_address(input: &str) -> Result<String, &'static str> {
    const UNREADABLE: &str =
        "That doesn't look like a web address. Try something like https://books.example.com.";
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter the address you open ShelfSend with in your browser.");
    }
    let with_scheme = if input.contains("://") {
        input.to_owned()
    } else {
        let guess = Url::parse(&format!("http://{input}")).map_err(|_| UNREADABLE)?;
        format!("{}://{input}", if is_this_computer(&guess) { "http" } else { "https" })
    };
    let url = Url::parse(&with_scheme).map_err(|_| UNREADABLE)?;
    match url.scheme() {
        "https" => {}
        "http" if is_this_computer(&url) => {}
        // The page can write to the Kindle, so it must not be possible for
        // someone else on the network to change it on the way.
        "http" => {
            return Err("ShelfSend needs an https:// address, unless it runs on this computer.")
        }
        _ => return Err(UNREADABLE),
    }
    Ok(url.origin().ascii_serialization())
}

fn is_this_computer(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(name)) => name == "localhost" || name.ends_with(".localhost"),
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

pub fn has_origin(address: &str, origin: &str) -> bool {
    Url::parse(address).is_ok_and(|url| url.origin().ascii_serialization() == origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_ways_people_type_an_address() {
        for (input, origin) in [
            ("https://books.example.com/library?x=1", "https://books.example.com"),
            ("  Books.Example.com ", "https://books.example.com"),
            ("192.168.1.20:8443", "https://192.168.1.20:8443"),
            ("localhost:8080", "http://localhost:8080"),
            ("http://127.0.0.1:8080/", "http://127.0.0.1:8080"),
            ("http://[::1]:8080", "http://[::1]:8080"),
        ] {
            assert_eq!(parse_address(input).as_deref(), Ok(origin), "{input}");
        }
    }

    #[test]
    fn refuses_unsafe_and_unreadable_addresses() {
        for input in [
            "",
            "http://192.168.1.20:8080",
            "http://localhost.example.com",
            "file:///C:/x",
            "javascript://x",
            "not an address",
        ] {
            assert!(parse_address(input).is_err(), "{input}");
        }
    }

    #[test]
    fn only_the_servers_own_pages_count() {
        let origin = "https://books.example.com";
        assert!(has_origin("https://books.example.com/#/on-kindle", origin));
        for other in [
            "https://books.example.com.evil.test/",
            "https://books.example.com:444/",
            "http://books.example.com/",
            "about:blank",
        ] {
            assert!(!has_origin(other, origin), "{other}");
        }
    }
}
