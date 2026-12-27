use super::*;
use std::sync::Mutex;

const BUDGET: usize = 40_000;

#[derive(Default)]
struct ScriptedHost {
    replies: Vec<String>,
    seen: Vec<Value>,
    steps: Mutex<Vec<String>>,
    acted: Vec<String>,
    big: bool,
}

impl ScriptedHost {
    fn replying(replies: &[&str]) -> Self {
        Self {
            replies: replies.iter().map(|reply| (*reply).to_owned()).collect(),
            ..Default::default()
        }
    }

    async fn run(&mut self) -> Result<String, String> {
        converse(
            self,
            vec![json!({"role":"user","content":"status"})],
            BUDGET,
        )
        .await
    }

    fn result(&self, step: usize) -> &Value {
        &self.seen[step]["content"]
    }
}

impl Host for ScriptedHost {
    fn cancelled(&self) -> bool {
        false
    }

    fn say(&self, step: String) {
        self.steps.lock().unwrap().push(step);
    }

    async fn ask(&mut self, history: &mut [Value], index: usize) -> Result<String, String> {
        self.seen.push(history.last().unwrap().clone());
        let last = self.replies.len() - 1;
        Ok(self.replies[index.min(last)].clone())
    }

    async fn act(&mut self, tool: tools::Tool, _: usize) -> ToolOutcome {
        self.acted.push(format!("{tool:?}"));
        if self.big {
            return ToolOutcome::Done(json!({"log": format!("{}the end", "x".repeat(30_000))}));
        }
        ToolOutcome::Done(json!({"ok": true}))
    }

    async fn look_up(&self, calls: Vec<Call>, _: usize) -> Vec<(String, ToolOutcome)> {
        calls
            .into_iter()
            .map(|call| {
                let outcome = match call.tool {
                    tools::Tool::GetMachineLoad => ToolOutcome::Failed("no sampler".into()),
                    _ => ToolOutcome::Done(json!({"node": call.name})),
                };
                (call.name, outcome)
            })
            .collect()
    }
}

#[tokio::test]
async fn an_unreadable_reply_is_sent_back_and_the_task_goes_on() {
    let mut host = ScriptedHost::replying(&[
        r#"{"tool":"inspect_node"}"#,
        r#"{"response":"cut"#,
        r#"{"tool":"inspect_node","node_id":4}"#,
        r#"{"response":"It is ready."}"#,
    ]);
    assert_eq!(host.run().await.unwrap(), "It is ready.");
    assert_eq!(host.result(1)["status"], "invalid");
    assert!(host.result(1)["error"]
        .as_str()
        .unwrap()
        .contains("node_id"));
    assert!(host.result(2)["error"]
        .as_str()
        .unwrap()
        .contains("not valid JSON"));
    assert_eq!(host.acted.len(), 1, "an unreadable reply runs nothing");
}

#[tokio::test]
async fn a_harness_that_never_returns_json_stops_after_three_corrections() {
    let mut host = ScriptedHost::replying(&[r#"{"response":"cut"#]);
    let error = host.run().await.unwrap_err();
    assert!(error.contains("4 times in a row"), "{error}");
    assert_eq!(host.seen.len(), 4);

    let mut host = ScriptedHost::replying(&["Two nodes wait for you."]);
    assert_eq!(host.run().await.unwrap(), "Two nodes wait for you.");
    assert_eq!(host.seen.len(), 4);
}

#[tokio::test]
async fn lookups_run_together_and_one_failure_keeps_the_others() {
    let mut host = ScriptedHost::replying(&[
        r#"{"calls":[{"tool":"inspect_node","node_id":4},{"tool":"get_machine_load"}]}"#,
        r#"{"calls":[{"tool":"terminate_nodes","node_ids":[4]}]}"#,
        r#"{"response":"Done."}"#,
    ]);
    host.run().await.unwrap();
    let results = &host.result(1)["results"];
    assert_eq!(results[0]["result"]["node"], "inspect_node");
    assert_eq!(results[1]["tool"], "get_machine_load");
    assert_eq!(results[1]["result"]["error"], "no sampler");
    assert!(host.result(2)["error"]
        .as_str()
        .unwrap()
        .contains("on its own"));
    assert!(host.acted.is_empty());
    assert_eq!(
        host.steps.lock().unwrap()[..2],
        [
            "Running inspect node, get machine load",
            "Completed 2 lookups, 1 failed"
        ]
    );
}

#[tokio::test]
async fn the_rest_of_a_large_result_is_one_call_away() {
    let mut host = ScriptedHost::replying(&[
        r#"{"tool":"get_fleet_overview"}"#,
        r#"{"tool":"read_result","result":1,"offset":10000}"#,
        r#"{"tool":"read_result","result":1,"offset":20000}"#,
        r#"{"tool":"read_result","result":1,"offset":30000}"#,
        r#"{"tool":"read_result","result":2}"#,
        r#"{"response":"Read it all."}"#,
    ]);
    host.big = true;
    host.run().await.unwrap();
    assert_eq!(host.result(1)["result"], 1);
    assert_eq!(host.result(1)["next_offset"], 10_000);
    assert_eq!(host.result(3)["next_offset"], 30_000);
    let last = host.result(4);
    assert_eq!(last["truncated"], false);
    assert!(last["partial"].as_str().unwrap().contains("the end"));
    assert_eq!(host.result(5)["status"], "failed");
    assert_eq!(host.acted.len(), 1, "the tool itself ran once");
}

#[tokio::test]
async fn the_model_is_warned_before_the_step_limit() {
    let mut host = ScriptedHost::replying(&[r#"{"tool":"get_machine_load"}"#]);
    let error = host.run().await.unwrap_err();
    assert!(error.contains("40-step limit"), "{error}");
    let warned: Vec<_> = host
        .seen
        .iter()
        .filter_map(|entry| entry["steps_left"].as_u64())
        .collect();
    assert_eq!(warned, [3, 2, 1]);
}
