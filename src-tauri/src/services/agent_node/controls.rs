use super::*;

pub fn validate_rename_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("name cannot be empty".to_string());
    }
    if trimmed.chars().count() > 80 {
        return Err("name too long (max 80 chars)".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn rename_node(node_id: i64, name: &str) -> Result<AgentNode, AgentNodeError> {
    let trimmed = validate_rename_name(name).map_err(AgentNodeError::Status)?;
    crate::session_naming::cleanup(node_id);
    db::update_agent_node_name(node_id, &trimmed)?;
    db::get_agent_node_by_id(node_id).map_err(AgentNodeError::from)
}
