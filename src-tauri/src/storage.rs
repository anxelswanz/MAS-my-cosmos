// S1 — Storage layer. Local-first: agent configs live as JSON under
// ~/.my-cosmos/agents/{sanitized-id}.json. Process can crash and recover from files.

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Agent {
    pub id: String, // name@team
    pub name: String,
    pub team: String,
    pub avatar: String,
    pub backend: String,
    #[serde(default)]
    pub provider: String,
    pub model: String,
    pub personality: String,
    pub memory: String,
    pub x: f64,
    pub y: f64,
}

pub fn root_dir() -> PathBuf {
    let mut dir = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    dir.push(".my-cosmos");
    dir
}

fn agents_dir() -> PathBuf {
    root_dir().join("agents")
}

// Filenames must be filesystem-safe; the real id is always kept inside the JSON.
fn sanitize(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

// Each agent is a FOLDER (identity system): ~/.my-cosmos/agents/{id}/ holding config.json,
// SOUL.md / MEMORY.md / EXPERIENCE.md, and a private memory/ subdir.
fn agent_dir(id: &str) -> PathBuf {
    agents_dir().join(sanitize(id))
}

fn agent_path(id: &str) -> PathBuf {
    agent_dir(id).join("config.json")
}

// Identity documents living beside config.json. `doc` is a stable key from the UI.
fn agent_doc_path(id: &str, doc: &str) -> Option<PathBuf> {
    let file = match doc {
        "soul" => "SOUL.md",
        "memory" => "MEMORY.md",
        "experience" => "EXPERIENCE.md",
        _ => return None,
    };
    Some(agent_dir(id).join(file))
}

// MEMORY.md is a bounded working memory (Hermes model): ~2.2K chars keeps it prefix-cache
// friendly when injected into the system prompt.
const MEMORY_CHAR_LIMIT: usize = 2200;

// Note: per-agent workdir / team workspace / memory dirs now live in the TS sidecar
// (astraea-executor.ts + memory/workspace stores); the Rust side only stores agent
// config JSON + the control token.

pub fn list_agents() -> Result<Vec<Agent>, String> {
    let dir = agents_dir();
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut agents = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !path.is_dir() {
            continue; // agents are folders now; ignore stray files
        }
        let config = path.join("config.json");
        let raw = match fs::read_to_string(&config) {
            Ok(raw) => raw,
            Err(_) => continue, // a folder without a config.json (e.g. only memory/) — skip
        };
        match serde_json::from_str::<Agent>(&raw) {
            Ok(agent) => agents.push(agent),
            Err(_) => continue, // skip corrupt configs rather than fail the whole list
        }
    }
    agents.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(agents)
}

/// Read one of an agent's identity documents (soul/memory/experience). "" when absent.
pub fn read_agent_doc(id: &str, doc: &str) -> Result<String, String> {
    let path = agent_doc_path(id, doc).ok_or_else(|| format!("unknown agent doc: {doc}"))?;
    match fs::read_to_string(&path) {
        Ok(s) => Ok(s),
        Err(_) => Ok(String::new()),
    }
}

/// Write an agent identity document. MEMORY.md is capped (Hermes 2.2K model).
pub fn write_agent_doc(id: &str, doc: &str, content: &str) -> Result<(), String> {
    let path = agent_doc_path(id, doc).ok_or_else(|| format!("unknown agent doc: {doc}"))?;
    if doc == "memory" && content.chars().count() > MEMORY_CHAR_LIMIT {
        return Err(format!("MEMORY.md 超出 {MEMORY_CHAR_LIMIT} 字符上限"));
    }
    fs::create_dir_all(agent_dir(id)).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())
}

// Read a produced artifact for in-app viewing. Base is the run's workspace: the custom
// folder if one was chosen, else the default team workspace. rel_path is resolved under
// base and MUST stay within it (no `..` escape).
pub fn read_artifact(team: &str, workspace_dir: Option<&str>, rel_path: &str) -> Result<String, String> {
    let base = match workspace_dir {
        Some(w) if !w.is_empty() => PathBuf::from(w),
        _ => root_dir().join("teams").join(sanitize(team)).join("workspace"),
    };
    let base = base.canonicalize().map_err(|e| format!("workspace not found: {e}"))?;
    let target = base.join(rel_path);
    let target = target.canonicalize().map_err(|e| format!("file not found: {e}"))?;
    if !target.starts_with(&base) {
        return Err("refused: path escapes the workspace".into());
    }
    // Cap at ~2MB so a giant/binary artifact can't wedge the UI.
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if meta.len() > 2_000_000 {
        return Err("file too large to preview (>2MB)".into());
    }
    fs::read_to_string(&target).map_err(|e| e.to_string())
}

pub fn read_agent(id: &str) -> Result<Agent, String> {
    let raw = fs::read_to_string(agent_path(id)).map_err(|e| e.to_string())?;
    serde_json::from_str::<Agent>(&raw).map_err(|e| e.to_string())
}

pub fn save_agent(agent: &Agent) -> Result<(), String> {
    fs::create_dir_all(agent_dir(&agent.id)).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(agent).map_err(|e| e.to_string())?;
    fs::write(agent_path(&agent.id), json).map_err(|e| e.to_string())
}

pub fn delete_agent(id: &str) -> Result<(), String> {
    let dir = agent_dir(id);
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| e.to_string())?; // drops config + docs + memory
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Teams — reusable squads. A Team is a first-class entity (own id, editable name,
// member set) that sediments from runs. Stored under ~/.my-cosmos/teams-meta/{id}.json.
// The team's accumulated memory lives separately under teams/{id}/memory/ (written by the
// sidecar, keyed by the same id) — deleting a Team also nukes that memory dir.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub member_ids: Vec<String>,
    #[serde(default)]
    pub lead_agent_id: Option<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

fn teams_meta_dir() -> PathBuf {
    root_dir().join("teams-meta")
}

fn team_path(id: &str) -> PathBuf {
    teams_meta_dir().join(format!("{}.json", sanitize(id)))
}

// The team's memory dir, keyed by team id (mirrors the sidecar: teams/{sanitize(id)}/memory).
fn team_memory_dir(id: &str) -> PathBuf {
    root_dir().join("teams").join(sanitize(id)).join("memory")
}

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// Order-independent dedup key for a member set.
fn member_key(members: &[String]) -> String {
    let mut sorted = members.to_vec();
    sorted.sort();
    sorted.join(",")
}

fn new_team_id(members: &[String]) -> String {
    let mut hasher = DefaultHasher::new();
    member_key(members).hash(&mut hasher);
    format!("team-{:x}-{}", hasher.finish() & 0xffff, now_millis())
}

pub fn list_teams() -> Result<Vec<Team>, String> {
    let dir = teams_meta_dir();
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut teams = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        if let Ok(team) = serde_json::from_str::<Team>(&raw) {
            teams.push(team);
        }
    }
    teams.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(teams)
}

// Direct upsert by id (used for rename / edits). Generates an id + timestamps if missing.
pub fn save_team(mut team: Team) -> Result<Team, String> {
    let now = now_millis();
    if team.id.is_empty() {
        team.id = new_team_id(&team.member_ids);
    }
    if team.created_at == 0 {
        team.created_at = now;
    }
    team.updated_at = now;
    fs::create_dir_all(teams_meta_dir()).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(&team).map_err(|e| e.to_string())?;
    fs::write(team_path(&team.id), json).map_err(|e| e.to_string())?;
    Ok(team)
}

// ---- Team lifecycle with the "one agent → one team" invariant (Doc §A) ------------------
// Teams are now created explicitly by the user (no auto-sediment). These enforce: an agent lives
// in at most one team; a team has ≥1 member; the Leader is always one of the members.

fn read_team(id: &str) -> Result<Team, String> {
    let raw = fs::read_to_string(team_path(id)).map_err(|_| format!("unknown team: {}", id))?;
    serde_json::from_str::<Team>(&raw).map_err(|e| e.to_string())
}

// Reject if any of `agent_ids` already belongs to a team other than `except_team`.
fn assert_free(agent_ids: &[String], except_team: Option<&str>) -> Result<(), String> {
    let teams = list_teams()?;
    for aid in agent_ids {
        if let Some(t) = teams
            .iter()
            .find(|t| Some(t.id.as_str()) != except_team && t.member_ids.iter().any(|m| m == aid))
        {
            return Err(format!(
                "agent {} 已在队伍「{}」中——一个 agent 只能在一个队",
                aid, t.name
            ));
        }
    }
    Ok(())
}

/// The team an agent currently belongs to, if any.
pub fn team_of_agent(agent_id: &str) -> Result<Option<Team>, String> {
    Ok(list_teams()?
        .into_iter()
        .find(|t| t.member_ids.iter().any(|m| m == agent_id)))
}

/// Create a team explicitly. Requires ≥1 member; every member must be team-less; the Leader
/// defaults to the first member and must be one of the members.
pub fn create_team(
    name: String,
    member_ids: Vec<String>,
    lead_agent_id: Option<String>,
) -> Result<Team, String> {
    if member_ids.is_empty() {
        return Err("一个队至少要有一个成员".into());
    }
    let mut seen = std::collections::HashSet::new();
    let members: Vec<String> = member_ids.into_iter().filter(|m| seen.insert(m.clone())).collect();
    assert_free(&members, None)?;
    let leader = lead_agent_id
        .filter(|l| members.iter().any(|m| m == l))
        .or_else(|| members.first().cloned());
    save_team(Team {
        id: String::new(),
        name,
        member_ids: members,
        lead_agent_id: leader,
        created_at: 0,
        updated_at: 0,
    })
}

/// Add a team-less agent to a team.
pub fn add_team_member(team_id: String, agent_id: String) -> Result<Team, String> {
    let mut team = read_team(&team_id)?;
    if team.member_ids.iter().any(|m| m == &agent_id) {
        return Ok(team); // already aboard
    }
    assert_free(std::slice::from_ref(&agent_id), Some(&team_id))?;
    team.member_ids.push(agent_id);
    if team.lead_agent_id.is_none() {
        team.lead_agent_id = team.member_ids.first().cloned();
    }
    save_team(team)
}

/// Remove an agent from a team. Removing the last member dissolves the team (returns None).
/// Removing the Leader (when others remain) is refused — reassign the Leader first.
pub fn remove_team_member(team_id: String, agent_id: String) -> Result<Option<Team>, String> {
    let mut team = read_team(&team_id)?;
    if !team.member_ids.iter().any(|m| m == &agent_id) {
        return Ok(Some(team));
    }
    let remaining: Vec<String> = team.member_ids.iter().filter(|m| *m != &agent_id).cloned().collect();
    if remaining.is_empty() {
        delete_team(&team_id)?;
        return Ok(None); // dissolved
    }
    if team.lead_agent_id.as_deref() == Some(agent_id.as_str()) {
        return Err("要移除的是队长，请先指定新的队长".into());
    }
    team.member_ids = remaining;
    Ok(Some(save_team(team)?))
}

/// Set a team's Leader — must be a current member.
pub fn set_team_leader(team_id: String, agent_id: String) -> Result<Team, String> {
    let mut team = read_team(&team_id)?;
    if !team.member_ids.iter().any(|m| m == &agent_id) {
        return Err("队长必须是队伍成员".into());
    }
    team.lead_agent_id = Some(agent_id);
    save_team(team)
}

/// One-time migration (Doc §A): old auto-sedimented teams overlap (an agent in many teams), which
/// violates the new one-team rule. Wipe them once; the user rebuilds explicitly. Marker prevents
/// re-wiping teams created after the migration.
pub fn migrate_wipe_teams_once() -> Result<(), String> {
    let dir = teams_meta_dir();
    let marker = dir.join(".migrated-one-team-v1");
    if marker.exists() {
        return Ok(());
    }
    if dir.exists() {
        for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().and_then(|s| s.to_str()) == Some("json") {
                let _ = fs::remove_file(path);
            }
        }
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let _ = fs::write(&marker, b"1");
    Ok(())
}

pub fn delete_team(id: &str) -> Result<(), String> {
    let path = team_path(id);
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    // Nuke the team's accumulated memory too (user confirmed) — only the memory dir, not the
    // whole teams/{id} tree (which also holds produced workspace artifacts).
    let mem = team_memory_dir(id);
    if mem.exists() {
        let _ = fs::remove_dir_all(&mem);
    }
    Ok(())
}

// Read a team's memory index (MEMORY.md) for in-app viewing. Returns "" when none yet.
pub fn read_team_memory(id: &str) -> Result<String, String> {
    let path = team_memory_dir(id).join("MEMORY.md");
    match fs::read_to_string(&path) {
        Ok(s) => Ok(s),
        Err(_) => Ok(String::new()),
    }
}
