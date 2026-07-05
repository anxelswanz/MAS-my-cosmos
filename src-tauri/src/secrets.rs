// S3 — Credentials. api_key is stored in the OS keychain, keyed by agent id.
// It never touches the JSON config, so it never leaves the machine in plaintext.

use keyring::Entry;

const SERVICE: &str = "my-cosmos";

fn entry(id: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, id).map_err(|e| e.to_string())
}

pub fn set_api_key(id: &str, key: &str) -> Result<(), String> {
    let entry = entry(id)?;
    if key.is_empty() {
        // Empty means "clear it".
        let _ = entry.delete_credential();
        return Ok(());
    }
    entry.set_password(key).map_err(|e| e.to_string())
}

pub fn get_api_key(id: &str) -> Option<String> {
    entry(id).ok()?.get_password().ok()
}

pub fn has_api_key(id: &str) -> bool {
    get_api_key(id).is_some()
}
