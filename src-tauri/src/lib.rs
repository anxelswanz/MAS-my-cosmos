mod astraea;
mod secrets;
mod storage;

use storage::{Agent, Team};

#[tauri::command]
fn list_agents() -> Result<Vec<Agent>, String> {
    storage::list_agents()
}

#[tauri::command]
fn save_agent(agent: Agent) -> Result<(), String> {
    storage::save_agent(&agent)
}

#[tauri::command]
fn delete_agent(id: String) -> Result<(), String> {
    storage::delete_agent(&id)
}

/// Read an agent identity document (doc = "soul" | "memory" | "experience"). "" when absent.
#[tauri::command]
fn read_agent_doc(id: String, doc: String) -> Result<String, String> {
    storage::read_agent_doc(&id, &doc)
}

/// Write an agent identity document. MEMORY.md is capped at ~2.2K chars (Hermes model).
#[tauri::command]
fn write_agent_doc(id: String, doc: String, content: String) -> Result<(), String> {
    storage::write_agent_doc(&id, &doc, &content)
}

#[tauri::command]
fn list_teams() -> Result<Vec<Team>, String> {
    // First read of the session runs the one-time wipe of the old overlapping teams (idempotent).
    let _ = storage::migrate_wipe_teams_once();
    storage::list_teams()
}

/// Direct upsert of a Team by id (rename only — member/leader edits go through the constrained
/// commands below so the one-agent-one-team invariant holds).
#[tauri::command]
fn save_team(team: Team) -> Result<Team, String> {
    storage::save_team(team)
}

/// Create a team explicitly (≥1 member, all team-less, Leader ∈ members).
#[tauri::command]
fn create_team(
    name: String,
    member_ids: Vec<String>,
    lead_agent_id: Option<String>,
) -> Result<Team, String> {
    storage::create_team(name, member_ids, lead_agent_id)
}

/// Add a team-less agent to a team.
#[tauri::command]
fn add_team_member(team_id: String, agent_id: String) -> Result<Team, String> {
    storage::add_team_member(team_id, agent_id)
}

/// Remove an agent from a team. Returns null when the team dissolves (last member removed).
#[tauri::command]
fn remove_team_member(team_id: String, agent_id: String) -> Result<Option<Team>, String> {
    storage::remove_team_member(team_id, agent_id)
}

/// Set a team's Leader (must be a member).
#[tauri::command]
fn set_team_leader(team_id: String, agent_id: String) -> Result<Team, String> {
    storage::set_team_leader(team_id, agent_id)
}

/// The team an agent currently belongs to (for one-team enforcement in the UI).
#[tauri::command]
fn team_of_agent(agent_id: String) -> Result<Option<Team>, String> {
    storage::team_of_agent(&agent_id)
}

#[tauri::command]
fn delete_team(id: String) -> Result<(), String> {
    storage::delete_team(&id)
}

/// Read a Team's accumulated memory index (MEMORY.md), keyed by the persistent team id.
#[tauri::command]
fn read_team_memory(id: String) -> Result<String, String> {
    storage::read_team_memory(&id)
}

#[tauri::command]
fn set_api_key(id: String, key: String) -> Result<(), String> {
    secrets::set_api_key(&id, &key)
}

#[tauri::command]
fn has_api_key(id: String) -> Result<bool, String> {
    Ok(secrets::has_api_key(&id))
}

/// Read a produced artifact (e.g. a .md) for in-app preview. Resolved under the run's
/// workspace with a `..`-escape guard.
#[tauri::command]
fn read_artifact(team: String, workspace_dir: Option<String>, rel_path: String) -> Result<String, String> {
    storage::read_artifact(&team, workspace_dir.as_deref(), &rel_path)
}

/// Providers the user has configured in the global astraea .env. MyCosmos only lets an
/// agent pick from these — no point offering a provider astraea can't authenticate.
#[tauri::command]
fn astraea_providers() -> Vec<String> {
    astraea::configured_providers()
}

/// Resolve the planner credentials for an agent: its provider + model (from config) and
/// api key (from the keychain). The Orchestrator's Planner reuses these so there is no
/// separate "planner key". Returns null when the agent has no key configured yet, so the
/// UI can show a clear "add a key to the lead agent" message instead of failing opaquely.
#[tauri::command]
fn planner_credentials(id: String) -> Result<Option<serde_json::Value>, String> {
    let agent = storage::read_agent(&id)?;
    match secrets::get_api_key(&id) {
        Some(api_key) => Ok(Some(serde_json::json!({
            "provider": agent.provider,
            "model": agent.model,
            "apiKey": api_key,
        }))),
        None => Ok(None),
    }
}

/// Expose the sidecar's control-API endpoint + token to the UI (it can't read the
/// filesystem itself). Reads ~/.my-cosmos/control.json written by the sidecar.
#[tauri::command]
fn control_config() -> Result<serde_json::Value, String> {
    let path = storage::root_dir().join("control.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("control API not ready ({e}). Is the sidecar running?"))?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

/// Best-effort: launch the MyCosmos sidecar (Team MCP + Orchestrator control API).
/// Kills any stale listener on the port first so the latest code always wins and we
/// never end up with a duplicate sidecar. Agents use /mcp/*, the UI uses /control/*.
fn start_team_mcp_server() {
    let entry = std::env::var("MYCOSMOS_TEAM_ENTRY").unwrap_or_else(|_| {
        "/Users/ronghuizhong/Documents/project/my_cosmos/app/team/http-entry.ts".to_string()
    });
    let port = std::env::var("MYCOSMOS_TEAM_PORT").unwrap_or_else(|_| "8787".to_string());
    // Free the port (best-effort), then exec bun as the child so the sidecar replaces it.
    let script = format!(
        "lsof -tiTCP:{port} -sTCP:LISTEN | xargs kill 2>/dev/null; exec bun {}",
        shell_quote(&entry)
    );
    match std::process::Command::new("sh").arg("-c").arg(&script).spawn() {
        Ok(_) => eprintln!("[mycosmos] sidecar starting on :{port} via bun {entry}"),
        Err(e) => eprintln!("[mycosmos] could not start sidecar ({e}). Run `npm run team:serve` manually."),
    }
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    start_team_mcp_server();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_agents,
            save_agent,
            delete_agent,
            read_agent_doc,
            write_agent_doc,
            list_teams,
            save_team,
            create_team,
            add_team_member,
            remove_team_member,
            set_team_leader,
            team_of_agent,
            delete_team,
            read_team_memory,
            set_api_key,
            has_api_key,
            planner_credentials,
            astraea_providers,
            read_artifact,
            control_config
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
