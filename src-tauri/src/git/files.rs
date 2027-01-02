use super::{primitives, project};
use std::collections::HashSet;
use std::path::Path;

pub(crate) fn project_files(selected: &str) -> Result<Vec<String>, String> {
    let repo = project::open(selected).map_err(|error| error.message().to_string())?;
    let folder = project::resolve_in(&repo, selected)?.relative_folder;
    let inside = |path: &str| {
        Path::new(path)
            .strip_prefix(&folder)
            .ok()
            .map(|path| path.to_string_lossy().replace('\\', "/"))
    };
    let mut options = primitives::status_options();
    let statuses = repo
        .statuses(Some(&mut options))
        .map_err(|error| error.message().to_string())?;
    let index = repo.index().map_err(|error| error.message().to_string())?;
    let deleted = git2::Status::WT_DELETED | git2::Status::INDEX_DELETED;
    let (gone, changed): (Vec<_>, Vec<_>) = statuses
        .iter()
        .filter(|entry| !entry.status().is_ignored())
        .filter_map(|entry| Some((entry.path().ok()?.to_string(), entry.status())))
        .partition(|(_, status)| status.intersects(deleted));
    let mut seen: HashSet<String> = gone.into_iter().map(|(path, _)| path).collect();
    Ok(changed
        .into_iter()
        .map(|(path, _)| path)
        .chain(
            index
                .iter()
                .map(|entry| String::from_utf8_lossy(&entry.path).into_owned()),
        )
        .filter(|path| seen.insert(path.clone()))
        .filter_map(|path| inside(&path))
        .collect())
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;
