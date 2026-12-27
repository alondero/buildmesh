use reqwest::header::{ACCEPT, AUTHORIZATION, USER_AGENT};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::pagination::{Page, PaginationPolicy, DEFAULT_PER_PAGE};
use super::sync::{rest_failure, GitHubClient, GitHubError};

fn login(value: &Value) -> Value {
    value["user"]["login"].clone()
}

fn labels(value: &Value) -> Vec<Value> {
    value["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|label| label["name"].clone())
        .collect()
}

fn comment(value: &Value) -> Value {
    json!({
        "author": login(value),
        "at": value["created_at"],
        "body": value["body"].as_str().unwrap_or_default(),
        "url": value["html_url"],
    })
}

fn review(value: &Value) -> Value {
    json!({
        "author": login(value),
        "at": value["submitted_at"],
        "state": value["state"],
        "body": value["body"].as_str().unwrap_or_default(),
    })
}

fn review_comment(value: &Value) -> Value {
    json!({
        "author": login(value),
        "at": value["created_at"],
        "path": value["path"],
        "line": if value["line"].is_null() { &value["original_line"] } else { &value["line"] },
        "body": value["body"].as_str().unwrap_or_default(),
        "url": value["html_url"],
    })
}

fn listed(page: Result<Page<Value>, GitHubError>, shape: impl Fn(&Value) -> Value) -> Value {
    match page {
        Ok(page) => json!({
            "items": page.items.iter().map(shape).collect::<Vec<_>>(),
            "complete": page.completeness.complete,
        }),
        Err(error) => json!({ "unavailable": error.to_string() }),
    }
}

impl GitHubClient {
    fn read_rest<T: DeserializeOwned>(&self, path: &str) -> Result<T, GitHubError> {
        let response = self
            .client
            .get(self.rest_url(path))
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header(USER_AGENT, "buildmesh")
            .header(ACCEPT, "application/vnd.github+json")
            .send()?;
        let status = response.status();
        if !status.is_success() {
            return Err(rest_failure(status, response.text().unwrap_or_default()));
        }
        Ok(response.json()?)
    }

    fn read_list(&self, path: &str) -> Result<Page<Value>, GitHubError> {
        let url = self.rest_url(&format!("{path}?per_page={DEFAULT_PER_PAGE}"));
        self.get_all_pages(&url, &PaginationPolicy::DEFAULT, |item: &Value| {
            item["id"].to_string()
        })
    }

    pub(crate) fn issue_thread(
        &self,
        owner: &str,
        repo: &str,
        number: i64,
    ) -> Result<Value, GitHubError> {
        let base = format!("/repos/{owner}/{repo}/issues/{number}");
        let issue: Value = self.read_rest(&base)?;
        Ok(json!({
            "number": issue["number"],
            "title": issue["title"],
            "url": issue["html_url"],
            "state": issue["state"],
            "state_reason": issue["state_reason"],
            "is_pull_request": !issue["pull_request"].is_null(),
            "author": login(&issue),
            "labels": labels(&issue),
            "assignees": issue["assignees"].as_array().into_iter().flatten()
                .map(|user| user["login"].clone()).collect::<Vec<_>>(),
            "created_at": issue["created_at"],
            "updated_at": issue["updated_at"],
            "body": issue["body"].as_str().unwrap_or_default(),
            "comments": listed(self.read_list(&format!("{base}/comments")), comment),
        }))
    }

    pub(crate) fn is_pull_request(
        &self,
        owner: &str,
        repo: &str,
        number: i64,
    ) -> Result<bool, GitHubError> {
        let issue: Value = self.read_rest(&format!("/repos/{owner}/{repo}/issues/{number}"))?;
        Ok(!issue["pull_request"].is_null())
    }

    pub(crate) fn pull_request_thread(
        &self,
        owner: &str,
        repo: &str,
        number: i64,
    ) -> Result<Value, GitHubError> {
        let base = format!("/repos/{owner}/{repo}/pulls/{number}");
        let pull: Value = self.read_rest(&base)?;
        let sha = pull["head"]["sha"].as_str().unwrap_or_default();
        Ok(json!({
            "number": pull["number"],
            "title": pull["title"],
            "url": pull["html_url"],
            "state": pull["state"],
            "draft": pull["draft"],
            "merged_at": pull["merged_at"],
            "mergeable": pull["mergeable"],
            "mergeable_state": pull["mergeable_state"],
            "author": login(&pull),
            "labels": labels(&pull),
            "head": pull["head"]["ref"],
            "head_sha": sha,
            "base": pull["base"]["ref"],
            "additions": pull["additions"],
            "deletions": pull["deletions"],
            "changed_files": pull["changed_files"],
            "body": pull["body"].as_str().unwrap_or_default(),
            "checks": self.checks(owner, repo, sha),
            "reviews": listed(self.read_list(&format!("{base}/reviews")), review),
            "review_comments": listed(self.read_list(&format!("{base}/comments")), review_comment),
            "comments": listed(
                self.read_list(&format!("/repos/{owner}/{repo}/issues/{number}/comments")),
                comment,
            ),
        }))
    }

    fn checks(&self, owner: &str, repo: &str, sha: &str) -> Value {
        if sha.is_empty() {
            return json!({ "unavailable": "GitHub reported no head commit" });
        }
        let base = format!("/repos/{owner}/{repo}/commits/{sha}");
        let runs = self
            .read_rest::<Value>(&format!("{base}/check-runs?per_page={DEFAULT_PER_PAGE}"))
            .map(|found| {
                let items: Vec<Value> = found["check_runs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|run| {
                        json!({
                            "name": run["name"],
                            "status": run["status"],
                            "conclusion": run["conclusion"],
                            "summary": run["output"]["title"],
                            "url": run["html_url"],
                        })
                    })
                    .collect();
                json!({ "total": found["total_count"], "items": items })
            })
            .unwrap_or_else(|error| json!({ "unavailable": error.to_string() }));
        let statuses = self
            .read_rest::<Value>(&format!("{base}/status?per_page={DEFAULT_PER_PAGE}"))
            .map(|found| {
                let items: Vec<Value> = found["statuses"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|status| {
                        json!({
                            "name": status["context"],
                            "state": status["state"],
                            "summary": status["description"],
                            "url": status["target_url"],
                        })
                    })
                    .collect();
                json!({ "total": found["total_count"], "items": items })
            })
            .unwrap_or_else(|error| json!({ "unavailable": error.to_string() }));
        json!({ "runs": runs, "statuses": statuses })
    }

    pub(crate) fn set_issue_state(
        &self,
        owner: &str,
        repo: &str,
        number: i64,
        open: bool,
    ) -> Result<(), GitHubError> {
        let response = self
            .client
            .patch(self.rest_url(&format!("/repos/{owner}/{repo}/issues/{number}")))
            .header(AUTHORIZATION, format!("Bearer {}", self.token))
            .header(USER_AGENT, "buildmesh")
            .header(ACCEPT, "application/vnd.github+json")
            .json(&json!({ "state": if open { "open" } else { "closed" } }))
            .send()?;
        let status = response.status();
        if !status.is_success() {
            return Err(rest_failure(status, response.text().unwrap_or_default()));
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "threads_tests.rs"]
mod tests;
