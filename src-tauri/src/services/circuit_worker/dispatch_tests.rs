use super::*;
use crate::agent::process::{testing::insert_standin, PROCESS_REGISTRY};
use crate::circuit::context::CircuitContext;
use crate::circuit::model::{
    CircuitEdge, CircuitGraph, CircuitNode, CircuitNodeKind, EdgeCondition, GithubActionKind,
    StepOutcome, CIRCUIT_GRAPH_VERSION,
};
use crate::circuit::stepper::{Capacity, StepStatus};
use crate::db::circuit::evidence::{EffectIntent, EffectKind, EvidenceWrite};
use crate::db::CircuitStepOp;
use crate::models::{EnvType, SessionStatus};
use crate::services::circuit_worker::observation::{
    observe_waits_with, WaitObservation, ACTIVE_WAIT_MS, YIELDED_WAIT_MS,
};
use crate::services::circuit_worker::run_failure::{load_run_payload, RunPayload};
use crate::services::circuit_worker::{
    drain_effect_outcomes, fenced_history_revision, load_steps, persist_effect_outcome,
    persist_transition_checked, spawn,
};
use rusqlite::OptionalExtension;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

/// Recorded external calls. A missing write override means the prompt was
/// accepted (`Ok(true)`); `Ok(false)` is a real ownership miss and must not
/// be the default.
#[derive(Default)]
pub struct FakeHost {
    pub spawns: RefCell<Vec<(i64, i64, String)>>,
    pub prompts: RefCell<Vec<RecordedPrompt>>,
    pub notifications: RefCell<Vec<(i64, String, String)>>,
    pub pr_ready: RefCell<Vec<(i64, i64)>>,
    pub attention: RefCell<Vec<i64>>,
    pub stopped: RefCell<Vec<i64>>,
    pub stop_error: RefCell<Option<String>>,
    pub spawn_error: RefCell<Option<String>>,
    live_retry: RefCell<Option<LiveRetry>>,
    pub write_override: RefCell<Option<Result<bool, String>>>,
    pub alive: Cell<bool>,
    pub input_stamp_value: RefCell<Option<String>>,
    pub stalled_task: RefCell<Option<String>>,
    pub report_revision: RefCell<Option<String>>,
    pub quiet_ms: Cell<Option<u128>>,
    /// Invoked at the start of each external call so a test can read the
    /// journal at the moment dispatch begins.
    pub at_external: RefCell<Option<Box<dyn FnMut()>>>,
}

pub struct RecordedPrompt {
    pub agent_id: i64,
    pub text: String,
    pub expected_input: Option<String>,
}

struct LiveRetry {
    store: crate::preferences::PreferencesStore,
    prompt: String,
    turn: crate::circuit::handoff::HandoffTurn,
}

impl FakeHost {
    fn note_external(&self) {
        if let Some(hook) = self.at_external.borrow_mut().as_mut() {
            hook();
        }
    }
}

impl EffectHost for FakeHost {
    fn emit_notification(&self, run_id: i64, message: String, severity: String) {
        self.note_external();
        self.notifications
            .borrow_mut()
            .push((run_id, message, severity));
    }

    fn emit_pr_ready(&self, run_id: i64, node_id: i64) {
        self.note_external();
        self.pr_ready.borrow_mut().push((run_id, node_id));
    }

    fn mark_attention(&self, node_id: i64) {
        self.note_external();
        self.attention.borrow_mut().push(node_id);
    }

    fn spawn_step_agent(
        &self,
        run_id: i64,
        mesh_id: i64,
        view: &mut RunView,
        node_id: &str,
    ) -> Result<(), String> {
        self.note_external();
        self.spawns
            .borrow_mut()
            .push((run_id, mesh_id, node_id.to_string()));
        if let Some(retry) = self.live_retry.borrow().as_ref() {
            return spawn::retry_live_agent(
                Some(&retry.store),
                run_id,
                view,
                node_id,
                &retry.prompt,
                Some(&retry.turn),
                None,
            );
        }
        match self.spawn_error.borrow().clone() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    fn input_stamp(&self, _agent_id: i64) -> Option<String> {
        self.input_stamp_value.borrow().clone()
    }

    fn write_prompt(
        &self,
        prepared: &PreparedPrompt,
        expected_input: Option<&str>,
        _still_current: &dyn Fn() -> Result<bool, String>,
    ) -> Result<bool, String> {
        self.note_external();
        self.prompts.borrow_mut().push(RecordedPrompt {
            agent_id: prepared.node_id(),
            text: prepared.text().to_string(),
            expected_input: expected_input.map(str::to_string),
        });
        self.write_override.borrow().clone().unwrap_or(Ok(true))
    }

    fn agent_alive(&self, _agent_id: i64) -> bool {
        self.alive.get()
    }

    fn stop_agent(&self, agent_id: i64) -> Result<(), String> {
        self.note_external();
        self.stopped.borrow_mut().push(agent_id);
        match self.stop_error.borrow().clone() {
            Some(error) => Err(error),
            None => spawn::stop_overdue_agent(agent_id),
        }
    }

    fn millis_since_last_output(&self, _agent_id: i64) -> Option<u128> {
        self.quiet_ms.get()
    }

    fn stalled_background_task(&self, _node: &AgentNode) -> Option<String> {
        self.stalled_task.borrow().clone()
    }

    fn assistant_revision(&self, _run_id: i64, _node: &AgentNode) -> Option<String> {
        self.report_revision.borrow().clone()
    }
}

static SEQ: AtomicU64 = AtomicU64::new(1);

fn seq() -> u64 {
    SEQ.fetch_add(1, Ordering::Relaxed)
}

struct Scratch {
    db: crate::db::test_support::IsolatedDbGuard,
    dir: tempfile::TempDir,
    mesh_id: i64,
    path: String,
}

struct World {
    _db: crate::db::test_support::IsolatedDbGuard,
    _dir: tempfile::TempDir,
    active: db::ActiveCircuitRun,
    view: RunView,
    run_id: i64,
}

impl Scratch {
    fn new() -> Self {
        let db = crate::db::test_support::isolated();
        // The run id is reserved before the run exists. The worker's
        // cancellation registry is process-wide and keyed by run id, so a run
        // id another database could also hand out would let that database's
        // cancellation invalidate this batch (issue #2663).
        crate::db::test_support::seed_unique_circuit_run_ids();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap().to_string();
        let mesh = db::create_mesh(
            &format!("effect-dispatch-{}-{}", std::process::id(), seq()),
            &path,
        )
        .unwrap();
        Self {
            db,
            dir,
            mesh_id: mesh.id,
            path,
        }
    }

    fn agent(&self) -> crate::models::AgentNode {
        self.agent_on("grok")
    }

    fn agent_on(&self, provider: &str) -> crate::models::AgentNode {
        db::create_agent_node(db::NewAgentNode {
            mesh_id: self.mesh_id,
            name: &format!("dispatch-agent-{}-{}", std::process::id(), seq()),
            path: &self.path,
            branch: "work",
            env: EnvType::Windows,
            provider,
            worktree_name: None,
            source_issue: None,
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree: false,
            head_repo_owner: None,
            head_repo_clone_url: None,
            worktree_path: None,
            spawn_configuration: None,
        })
        .unwrap()
    }

    fn start(
        self,
        graph: CircuitGraph,
        steps: Vec<CircuitStepOp>,
        intents: &[EffectIntent],
        mut context: CircuitContext,
        db_state_after: Option<&str>,
    ) -> World {
        let json = graph.to_json().unwrap();
        let circuit = db::create_autopilot_circuit(
            self.mesh_id,
            &format!("dispatch-{}-{}", std::process::id(), seq()),
            "",
            &json,
        )
        .unwrap();
        let run_id = db::create_circuit_run(
            circuit.id,
            self.mesh_id,
            &format!("manual:dispatch-{}-{}", std::process::id(), seq()),
            "{}",
        )
        .unwrap();
        assert!(
            run_id >= crate::db::test_support::reserved_run_id_floor(),
            "the dispatch batch is keyed by run id in a process-wide registry, so the fixture must \
             hold one no other database holds: {run_id}"
        );
        db::set_circuit_run_state(run_id, "running").unwrap();
        context.with_run(run_id);
        db::circuit::evidence::commit_transition(
            run_id,
            Some("running"),
            &crate::db::circuit::context_store::ContextChange::from_context(&context),
            &steps,
            EvidenceWrite {
                intents,
                ..Default::default()
            },
        )
        .unwrap();
        let active = db::list_active_circuit_runs()
            .unwrap()
            .into_iter()
            .find(|active| active.run.id == run_id)
            .expect("running run is active");
        if let Some(state) = db_state_after {
            db::set_circuit_run_state(run_id, state).unwrap();
        }
        let view = RunView {
            run_id,
            graph,
            state: RunState::Running,
            context,
            steps: steps
                .into_iter()
                .map(|step| crate::circuit::stepper::StepView {
                    node_id: step.node_id,
                    attempt: step.attempt,
                    status: StepStatus::Running,
                    outcome: None,
                    error: None,
                    agent_node_id: step.agent_node_id,
                })
                .collect(),
        };
        World {
            _db: self.db,
            _dir: self.dir,
            active,
            view,
            run_id,
        }
    }
}

fn spawn_kind() -> CircuitNodeKind {
    CircuitNodeKind::SpawnAgentNode {
        prompt: "work".into(),
        name: None,
        provider: None,
        model: None,
        effort: None,
        extra_args: None,
        timeout_seconds: None,
    }
}

fn one_node(id: &str, kind: CircuitNodeKind) -> CircuitGraph {
    CircuitGraph {
        version: CIRCUIT_GRAPH_VERSION,
        blueprint: None,
        nodes: vec![CircuitNode {
            id: id.into(),
            kind,
        }],
        edges: vec![],
    }
}

fn running_step(node_id: &str, agent_node_id: Option<i64>) -> CircuitStepOp {
    CircuitStepOp {
        node_id: node_id.into(),
        status: "running".into(),
        outcome: None,
        error: None,
        agent_node_id,
        attempt: 1,
        fresh_attempt: false,
    }
}

fn intent(node_id: &str, kind: EffectKind) -> EffectIntent {
    EffectIntent {
        node_id: node_id.into(),
        attempt: 1,
        kind,
    }
}

fn dispatch(world: &mut World, host: &FakeHost, effects: &[Effect]) -> DispatchedEffects {
    dispatch_effects(host, &world.active, &mut world.view, effects, None).expect("dispatch runs")
}

/// Dispatch a batch against the profile the test owns.
///
/// The prompts, turn markers and retained payloads land under *that* profile
/// directory rather than the ambient one (issue #1482).
fn dispatch_in(
    world: &mut World,
    host: &FakeHost,
    effects: &[Effect],
    store: &crate::preferences::PreferencesStore,
) -> DispatchedEffects {
    dispatch_effects_from(store, host, &world.active, &mut world.view, effects, None)
        .expect("dispatch runs")
}

fn effect_state(run_id: i64, node_id: &str, kind: &str) -> Option<String> {
    db::read_conn()
        .unwrap()
        .query_row(
            "SELECT state FROM circuit_effects WHERE run_id=?1 AND node_id=?2 AND kind=?3",
            rusqlite::params![run_id, node_id, kind],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
}

fn effect_rows(run_id: i64) -> i64 {
    db::read_conn()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM circuit_effects WHERE run_id=?1",
            [run_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn history_kinds(run_id: i64) -> Vec<String> {
    let conn = db::read_conn().unwrap();
    let mut stmt = conn
        .prepare("SELECT kind FROM circuit_run_history WHERE run_id=?1 ORDER BY id")
        .unwrap();
    stmt.query_map(rusqlite::params![run_id], |row| row.get(0))
        .unwrap()
        .map(|row| row.unwrap())
        .collect()
}

fn step_agent(run_id: i64, node_id: &str) -> Option<i64> {
    db::read_conn()
        .unwrap()
        .query_row(
            "SELECT agent_node_id FROM autopilot_circuit_run_steps WHERE run_id=?1 AND node_id=?2",
            rusqlite::params![run_id, node_id],
            |row| row.get(0),
        )
        .unwrap()
}

fn pin_ready_turn(agent_id: i64) -> String {
    db::update_agent_node_status(agent_id, SessionStatus::Ready).unwrap();
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET session_started_at=42 WHERE id=?1",
            [agent_id],
        )
        .unwrap();
    db::agent_turn_stamp(agent_id)
        .unwrap()
        .expect("session start and status stamp")
}

fn probe_state(
    host: &FakeHost,
    run_id: i64,
    node_id: &'static str,
    kind: &'static str,
) -> Rc<RefCell<String>> {
    let seen = Rc::new(RefCell::new(String::new()));
    let probe = Rc::clone(&seen);
    *host.at_external.borrow_mut() = Some(Box::new(move || {
        *probe.borrow_mut() = effect_state(run_id, node_id, kind).unwrap_or_default();
    }));
    seen
}

#[test]
fn spawn_effect_claims_then_dispatches_once_and_a_closed_gate_does_neither() {
    let closed = Scratch::new().start(
        one_node("spawn", spawn_kind()),
        vec![running_step("spawn", None)],
        &[intent("spawn", EffectKind::Spawn)],
        CircuitContext::new(),
        Some("cancelled"),
    );
    let mut closed = closed;
    let closed_host = FakeHost::default();
    let blocked = dispatch(
        &mut closed,
        &closed_host,
        &[Effect::SpawnAgentNode {
            node_id: "spawn".into(),
        }],
    );
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.spawns.borrow().is_empty());
    assert_eq!(
        effect_state(closed.run_id, "spawn", "spawn").as_deref(),
        Some("intent")
    );

    let mut open = Scratch::new().start(
        one_node("spawn", spawn_kind()),
        vec![running_step("spawn", None)],
        &[intent("spawn", EffectKind::Spawn)],
        CircuitContext::new(),
        None,
    );
    let host = FakeHost::default();
    *host.spawn_error.borrow_mut() = Some("boom".into());
    let seen = probe_state(&host, open.run_id, "spawn", "spawn");
    let effect = Effect::SpawnAgentNode {
        node_id: "spawn".into(),
    };
    let pass = dispatch(&mut open, &host, std::slice::from_ref(&effect));
    assert_eq!(seen.borrow().as_str(), "possible_dispatch");
    assert_eq!(host.spawns.borrow().len(), 1);
    assert!(matches!(
        &pass.outcomes[..],
        [CircuitEvent::EffectUncertain { node_id, attempt: 1, reason }]
            if node_id == "spawn" && reason.contains("boom") && reason.contains("unverified")
    ));
    assert_eq!(
        effect_state(open.run_id, "spawn", "spawn").as_deref(),
        Some("possible_dispatch")
    );
    let again = dispatch(&mut open, &host, &[effect]);
    assert!(again.outcomes.is_empty());
    assert_eq!(host.spawns.borrow().len(), 1);
}

#[test]
fn unacknowledged_live_agent_retry_retains_its_turn_and_parks_without_redispatch() {
    use crate::circuit::handoff::{agent_turn_from, HandoffTurn};
    let scratch = Scratch::new();
    let agent = scratch.agent();
    db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
    let store = crate::preferences::PreferencesStore::new(scratch.dir.path().join("profile"));
    let mut world = scratch.start(
        one_node("spawn", spawn_kind()),
        vec![running_step("spawn", Some(agent.id))],
        &[intent("spawn", EffectKind::Spawn)],
        CircuitContext::new(),
        None,
    );
    insert_standin(&PROCESS_REGISTRY, agent.id);
    crate::circuit::evaluator::register_circuit(agent.id);
    let turn = HandoffTurn {
        node_id: "spawn".into(),
        attempt: 1,
    };
    let host = FakeHost::default();
    *host.live_retry.borrow_mut() = Some(LiveRetry {
        store: store.clone(),
        prompt: "retry this turn".into(),
        turn: turn.clone(),
    });
    let effect = Effect::SpawnAgentNode {
        node_id: "spawn".into(),
    };
    // Real retry service, DB writes and delivery operation; only the PTY is a
    // stand-in. It emits no output, so none of the bounded Enters is acknowledged.
    let pass = dispatch(&mut world, &host, std::slice::from_ref(&effect));
    PROCESS_REGISTRY.kill_session(agent.id);
    crate::circuit::evaluator::unregister(agent.id);
    assert!(matches!(
        &pass.outcomes[..],
        [CircuitEvent::EffectUncertain { node_id, attempt: 1, reason }]
            if node_id == "spawn" && reason.contains("acknowledgement")
    ));
    assert_eq!(
        effect_state(world.run_id, "spawn", "spawn").as_deref(),
        Some("possible_dispatch")
    );
    assert_eq!(
        db::get_agent_node_by_id(agent.id).unwrap().status,
        SessionStatus::Running
    );
    assert_eq!(agent_turn_from(&store, world.run_id, agent.id), Some(turn));
    let transition = crate::circuit::stepper::advance(&mut world.view, &pass.outcomes[0]);
    persist_transition_checked(world.run_id, &mut world.view, &transition).unwrap();
    let step = db::list_circuit_run_steps(world.run_id).unwrap().remove(0);
    assert_eq!(step.status, "unverified");
    assert_eq!(step.agent_node_id, Some(agent.id));
    let request = crate::db::circuit::evidence::prompt_delivery::CircuitPromptRequest {
        run_id: world.run_id,
        node_id: "spawn".into(),
        attempt: 1,
        expected_revision: world
            .view
            .context
            .get("evidence.revision")
            .unwrap()
            .parse()
            .unwrap(),
    };
    assert_eq!(
        crate::services::circuit_prompt::payload_from(&store, &request).unwrap(),
        "retry this turn"
    );
    assert!(dispatch(&mut world, &host, &[effect]).outcomes.is_empty());
    assert_eq!(
        host.spawns.borrow().len(),
        1,
        "uncertain input must not be dispatched again"
    );
}

#[test]
fn inject_pty_effect_claims_then_writes_the_prompt() {
    let graph = one_node(
        "inject",
        CircuitNodeKind::InjectPty {
            prompt: "follow up".into(),
            target_node_id: Some("$source".into()),
        },
    );
    let closed_scratch = Scratch::new();
    let closed_agent = closed_scratch.agent();
    let mut closed_context = CircuitContext::new();
    closed_context.set("source.agent_id", closed_agent.id.to_string());
    let mut closed = closed_scratch.start(
        graph.clone(),
        vec![running_step("inject", None)],
        &[intent("inject", EffectKind::Prompt)],
        closed_context,
        Some("cancelled"),
    );
    let closed_host = FakeHost::default();
    *closed_host.input_stamp_value.borrow_mut() = Some("stamp-1".into());
    let blocked = dispatch(
        &mut closed,
        &closed_host,
        &[Effect::InjectPty {
            node_id: "inject".into(),
            prompt: "follow up".into(),
            target_node_id: Some("$source".into()),
        }],
    );
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.prompts.borrow().is_empty());
    assert_eq!(
        effect_state(closed.run_id, "inject", "prompt").as_deref(),
        Some("intent")
    );
    assert_ne!(
        db::get_agent_node_by_id(closed_agent.id).unwrap().status,
        SessionStatus::Running
    );

    let scratch = Scratch::new();
    let agent = scratch.agent();
    db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
    let mut context = CircuitContext::new();
    context.set("source.agent_id", agent.id.to_string());
    let mut open = scratch.start(
        graph,
        vec![running_step("inject", None)],
        &[intent("inject", EffectKind::Prompt)],
        context,
        None,
    );
    let host = FakeHost::default();
    *host.input_stamp_value.borrow_mut() = Some("stamp-1".into());
    let seen = probe_state(&host, open.run_id, "inject", "prompt");
    let pass = dispatch(
        &mut open,
        &host,
        &[Effect::InjectPty {
            node_id: "inject".into(),
            prompt: "follow up".into(),
            target_node_id: Some("$source".into()),
        }],
    );
    assert_eq!(seen.borrow().as_str(), "possible_dispatch");
    assert_eq!(host.prompts.borrow().len(), 1);
    assert_eq!(host.prompts.borrow()[0].agent_id, agent.id);
    assert!(host.prompts.borrow()[0].text.contains("follow up"));
    assert_eq!(
        host.prompts.borrow()[0].expected_input.as_deref(),
        Some("stamp-1")
    );
    assert!(matches!(
        &pass.outcomes[..],
        [CircuitEvent::PromptDelivered { node_id, attempt: 1 }] if node_id == "inject"
    ));
    assert_eq!(
        effect_state(open.run_id, "inject", "prompt").as_deref(),
        Some("acknowledged")
    );
    assert_eq!(
        db::get_agent_node_by_id(agent.id).unwrap().status,
        SessionStatus::Running
    );
    let kinds = history_kinds(open.run_id);
    let claimed = kinds
        .iter()
        .position(|kind| kind == "effect_possible_dispatch")
        .unwrap();
    let submitted = kinds
        .iter()
        .position(|kind| kind == "prompt_submitted")
        .unwrap();
    let acked = kinds
        .iter()
        .position(|kind| kind == "effect_result")
        .unwrap();
    assert!(claimed < submitted && submitted < acked);
}

/// A harness with no lifecycle of its own can only end a turn through its
/// result file, so a prompt without a result contract still opens a turn that
/// owes one. A harness with hooks keeps the contract-only behaviour.
#[test]
fn inject_pty_asks_a_file_only_harness_for_a_result_file() {
    for (provider, owes_result) in [("dsh", true), ("perch", false), ("grok", false)] {
        let scratch = Scratch::new();
        // The profile this case owns: the brief and the turn marker the
        // dispatch path stages live under it (issue #1482).
        let store = crate::preferences::PreferencesStore::new(scratch.dir.path().join("app-data"));
        let agent = scratch.agent_on(provider);
        db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
        let mut context = CircuitContext::new();
        context.set("source.agent_id", agent.id.to_string());
        let mut world = scratch.start(
            one_node(
                "inject",
                CircuitNodeKind::InjectPty {
                    prompt: "follow up".into(),
                    target_node_id: Some("$source".into()),
                },
            ),
            vec![running_step("inject", None)],
            &[intent("inject", EffectKind::Prompt)],
            context,
            None,
        );
        let host = FakeHost::default();
        *host.input_stamp_value.borrow_mut() = Some("stamp-1".into());
        dispatch_in(
            &mut world,
            &host,
            &[Effect::InjectPty {
                node_id: "inject".into(),
                prompt: "follow up".into(),
                target_node_id: Some("$source".into()),
            }],
            &store,
        );
        assert_eq!(host.prompts.borrow().len(), 1, "{provider}");
        let brief_path =
            crate::circuit::handoff::paths_in(store.profile_dir(), world.run_id, "inject", 1)
                .prompt;
        let brief = std::fs::read_to_string(&brief_path).unwrap_or_else(|error| {
            panic!(
                "{provider}: the dispatch path must stage the brief under the store's profile \
                 directory ({brief_path:?}): {error}"
            )
        });
        let owed = crate::circuit::handoff::expected_result_from(&store, world.run_id, agent.id);
        assert_eq!(owed.is_some(), owes_result, "{provider}");
        assert_eq!(
            brief.contains("write your final report"),
            owes_result,
            "{provider}: {brief}"
        );
        if let Some(owed) = owed {
            assert!(owed.ends_with("inject-attempt1.result.md"), "{owed:?}");
            assert_eq!(
                host.assistant_revision(world.run_id, &agent),
                None,
                "the fake host has no transcript"
            );
            assert_eq!(
                crate::services::circuit_worker::result_handoff::current_turn_revision_from(
                    &store,
                    world.run_id,
                    &agent
                ),
                Some(crate::services::circuit_worker::result_handoff::turn_revision(&owed)),
                "{provider}: a file-only turn is named by the file it owes"
            );
        }
    }
}

fn claimed_delivery(agent_id: i64, prefix: &str, task_id: Option<&str>) -> CircuitContext {
    let stamp = pin_ready_turn(agent_id);
    let mut context = CircuitContext::new();
    context.set(&format!("node.spawn.{prefix}.delivery"), "claimed");
    context.set(&format!("node.spawn.{prefix}.stamp"), stamp);
    context.set(&format!("node.spawn.{prefix}.revision"), "rev-1");
    context.set(&format!("node.spawn.{prefix}.input"), "owned-input");
    if let Some(task_id) = task_id {
        context.set("node.spawn.nudge.task_id", task_id);
    }
    context
}

fn ready_host() -> FakeHost {
    let host = FakeHost::default();
    host.alive.set(true);
    *host.report_revision.borrow_mut() = Some("rev-1".into());
    host
}

#[test]
fn continue_effect_requires_a_claimed_delivery_before_the_write() {
    let graph = one_node("spawn", spawn_kind());
    let unclaimed_scratch = Scratch::new();
    let unclaimed_agent = unclaimed_scratch.agent();
    pin_ready_turn(unclaimed_agent.id);
    let mut unclaimed = unclaimed_scratch.start(
        graph.clone(),
        vec![running_step("spawn", Some(unclaimed_agent.id))],
        &[],
        CircuitContext::new(),
        None,
    );
    let unclaimed_host = ready_host();
    let skipped = dispatch(
        &mut unclaimed,
        &unclaimed_host,
        &[Effect::ContinueAgentTurn {
            node_id: "spawn".into(),
            target_agent_id: unclaimed_agent.id,
            prompt: "go on".into(),
        }],
    );
    assert!(skipped.outcomes.is_empty());
    assert!(unclaimed_host.prompts.borrow().is_empty());
    assert_eq!(
        db::get_agent_node_by_id(unclaimed_agent.id).unwrap().status,
        SessionStatus::Ready
    );

    let cancelled_scratch = Scratch::new();
    let cancelled_agent = cancelled_scratch.agent();
    let mut cancelled = cancelled_scratch.start(
        graph.clone(),
        vec![running_step("spawn", Some(cancelled_agent.id))],
        &[],
        claimed_delivery(cancelled_agent.id, "continuation", None),
        Some("cancelled"),
    );
    let cancelled_host = ready_host();
    let blocked = dispatch(
        &mut cancelled,
        &cancelled_host,
        &[Effect::ContinueAgentTurn {
            node_id: "spawn".into(),
            target_agent_id: cancelled_agent.id,
            prompt: "go on".into(),
        }],
    );
    assert!(blocked.outcomes.is_empty());
    assert!(cancelled_host.prompts.borrow().is_empty());
    assert_eq!(
        db::get_agent_node_by_id(cancelled_agent.id).unwrap().status,
        SessionStatus::Ready
    );

    let scratch = Scratch::new();
    let agent = scratch.agent();
    let mut open = scratch.start(
        graph,
        vec![running_step("spawn", Some(agent.id))],
        &[],
        claimed_delivery(agent.id, "continuation", None),
        None,
    );
    let host = ready_host();
    let pass = dispatch(
        &mut open,
        &host,
        &[Effect::ContinueAgentTurn {
            node_id: "spawn".into(),
            target_agent_id: agent.id,
            prompt: "go on".into(),
        }],
    );
    assert!(matches!(
        &pass.outcomes[..],
        [CircuitEvent::ContinuationDelivered { node_id, attempt: 1 }] if node_id == "spawn"
    ));
    assert_eq!(host.prompts.borrow().len(), 1);
    assert_eq!(
        host.prompts.borrow()[0].expected_input.as_deref(),
        Some("owned-input")
    );
    assert!(host.prompts.borrow()[0].text.contains("go on"));
    assert_eq!(
        db::get_agent_node_by_id(agent.id).unwrap().status,
        SessionStatus::Running
    );
    assert_eq!(effect_rows(open.run_id), 0);
}

/// Issue #1533: a busy reader pool **defers** the batch.
///
/// It does not fail the run — a transient shortage is not the run's fault —
/// and it does not leave the stepper's claim behind: a claim at `claimed`
/// is one the observation ignores, so the effect would be stranded rather
/// than retried. The deferred outcome releases the claim, and the batch
/// dispatches on the next pass.
#[test]
fn a_busy_pool_defers_the_batch_and_releases_the_claim() {
    let graph = one_node("spawn", spawn_kind());
    let scratch = Scratch::new();
    let agent = scratch.agent();
    let mut world = scratch.start(
        graph,
        vec![running_step("spawn", Some(agent.id))],
        &[],
        claimed_delivery(agent.id, "continuation", None),
        None,
    );
    let host = ready_host();

    // Hold the pool dry: every read now fails with the typed busy error.
    let held = crate::db::test_support::saturate_readers();

    let deferred = dispatch(
        &mut world,
        &host,
        &[Effect::ContinueAgentTurn {
            node_id: "spawn".into(),
            target_agent_id: agent.id,
            prompt: "go on".into(),
        }],
    );
    assert!(
        host.prompts.borrow().is_empty(),
        "a busy pool must not write a prompt"
    );
    assert!(
        matches!(
            &deferred.outcomes[..],
            [CircuitEvent::ContinuationDeferred { node_id, attempt: 1 }] if node_id == "spawn"
        ),
        "the batch is deferred and the claim released: {:?}",
        deferred.outcomes
    );

    // With the pool serving again, the same batch dispatches.
    drop(held);
    let pass = dispatch(
        &mut world,
        &host,
        &[Effect::ContinueAgentTurn {
            node_id: "spawn".into(),
            target_agent_id: agent.id,
            prompt: "go on".into(),
        }],
    );
    assert!(
        matches!(
            &pass.outcomes[..],
            [CircuitEvent::ContinuationDelivered { node_id, attempt: 1 }] if node_id == "spawn"
        ),
        "the deferred batch dispatches once the pool serves again: {:?}",
        pass.outcomes
    );
    assert_eq!(host.prompts.borrow().len(), 1);
}

#[test]
fn nudge_effect_requires_a_claimed_delivery_before_the_write() {
    let graph = one_node("spawn", spawn_kind());
    let unclaimed_scratch = Scratch::new();
    let unclaimed_agent = unclaimed_scratch.agent();
    pin_ready_turn(unclaimed_agent.id);
    let mut unclaimed = unclaimed_scratch.start(
        graph.clone(),
        vec![running_step("spawn", Some(unclaimed_agent.id))],
        &[],
        CircuitContext::new(),
        None,
    );
    let unclaimed_host = ready_host();
    *unclaimed_host.stalled_task.borrow_mut() = Some("task-7".into());
    let skipped = dispatch(
        &mut unclaimed,
        &unclaimed_host,
        &[Effect::NudgeIdleAgent {
            node_id: "spawn".into(),
            target_agent_id: unclaimed_agent.id,
            prompt: "wake".into(),
        }],
    );
    assert!(skipped.outcomes.is_empty());
    assert!(unclaimed_host.prompts.borrow().is_empty());

    let cancelled_scratch = Scratch::new();
    let cancelled_agent = cancelled_scratch.agent();
    let mut cancelled = cancelled_scratch.start(
        graph.clone(),
        vec![running_step("spawn", Some(cancelled_agent.id))],
        &[],
        claimed_delivery(cancelled_agent.id, "nudge", Some("task-7")),
        Some("cancelled"),
    );
    let cancelled_host = ready_host();
    *cancelled_host.stalled_task.borrow_mut() = Some("task-7".into());
    let blocked = dispatch(
        &mut cancelled,
        &cancelled_host,
        &[Effect::NudgeIdleAgent {
            node_id: "spawn".into(),
            target_agent_id: cancelled_agent.id,
            prompt: "wake".into(),
        }],
    );
    assert!(blocked.outcomes.is_empty());
    assert!(cancelled_host.prompts.borrow().is_empty());
    assert_eq!(
        db::get_agent_node_by_id(cancelled_agent.id).unwrap().status,
        SessionStatus::Ready
    );

    let scratch = Scratch::new();
    let agent = scratch.agent();
    let mut open = scratch.start(
        graph,
        vec![running_step("spawn", Some(agent.id))],
        &[],
        claimed_delivery(agent.id, "nudge", Some("task-7")),
        None,
    );
    let host = ready_host();
    *host.stalled_task.borrow_mut() = Some("task-7".into());
    let pass = dispatch(
        &mut open,
        &host,
        &[Effect::NudgeIdleAgent {
            node_id: "spawn".into(),
            target_agent_id: agent.id,
            prompt: "wake".into(),
        }],
    );
    assert!(matches!(
        &pass.outcomes[..],
        [CircuitEvent::NudgeDelivered { node_id, attempt: 1 }] if node_id == "spawn"
    ));
    assert_eq!(host.prompts.borrow().len(), 1);
    assert_eq!(
        host.prompts.borrow()[0].expected_input.as_deref(),
        Some("owned-input")
    );
    assert!(history_kinds(open.run_id)
        .iter()
        .any(|kind| kind == "prompt_submitted"));
    assert_eq!(effect_rows(open.run_id), 0);
    assert_eq!(
        db::get_agent_node_by_id(agent.id).unwrap().status,
        SessionStatus::Running
    );
}

#[test]
fn set_node_status_effect_does_not_dispatch_and_the_gate_stops_the_batch() {
    let effects = [
        Effect::SetNodeStatus {
            node_id: "status".into(),
            status: "completed".into(),
            target_node_id: None,
        },
        Effect::Notify {
            message: "shipped".into(),
        },
    ];
    let graph = one_node(
        "status",
        CircuitNodeKind::SetNodeStatus {
            status: crate::circuit::model::SessionStatusKind::Completed,
            target_node_id: None,
        },
    );
    let closed_scratch = Scratch::new();
    let closed_agent = closed_scratch.agent();
    db::update_agent_node_status(closed_agent.id, SessionStatus::Ready).unwrap();
    let mut closed = closed_scratch.start(
        graph.clone(),
        vec![running_step("status", None)],
        &[],
        CircuitContext::new(),
        Some("cancelled"),
    );
    let closed_host = FakeHost::default();
    let blocked = dispatch(&mut closed, &closed_host, &effects);
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.notifications.borrow().is_empty());
    assert_eq!(effect_rows(closed.run_id), 0);
    assert_eq!(
        db::get_agent_node_by_id(closed_agent.id).unwrap().status,
        SessionStatus::Ready
    );

    let scratch = Scratch::new();
    let agent = scratch.agent();
    db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
    let mut open = scratch.start(
        graph,
        vec![running_step("status", None)],
        &[],
        CircuitContext::new(),
        Some("completed"),
    );
    open.view.state = RunState::Completed;
    let host = FakeHost::default();
    let pass = dispatch(&mut open, &host, &effects);
    assert!(pass.outcomes.is_empty());
    assert_eq!(host.notifications.borrow().len(), 1);
    assert_eq!(host.notifications.borrow()[0].1, "shipped");
    assert_eq!(host.notifications.borrow()[0].2, "info");
    assert_eq!(effect_rows(open.run_id), 0);
    assert_eq!(
        db::get_agent_node_by_id(agent.id).unwrap().status,
        SessionStatus::Ready
    );
}

#[test]
fn close_agent_effect_deletes_the_agent_only_while_the_gate_is_open() {
    let graph = CircuitGraph {
        version: CIRCUIT_GRAPH_VERSION,
        blueprint: None,
        nodes: vec![
            CircuitNode {
                id: "spawn".into(),
                kind: spawn_kind(),
            },
            CircuitNode {
                id: "close".into(),
                kind: CircuitNodeKind::CloseAgentNode {
                    target_node_id: Some("spawn".into()),
                },
            },
        ],
        edges: vec![CircuitEdge {
            from: "spawn".into(),
            to: "close".into(),
            condition: Default::default(),
        }],
    };
    let effect = Effect::CloseAgentNode {
        node_id: "close".into(),
        target_node_id: Some("spawn".into()),
    };
    let closed_scratch = Scratch::new();
    let closed_agent = closed_scratch.agent();
    let mut closed = closed_scratch.start(
        graph.clone(),
        vec![
            running_step("spawn", Some(closed_agent.id)),
            running_step("close", None),
        ],
        &[],
        CircuitContext::new(),
        Some("cancelled"),
    );
    let closed_host = FakeHost::default();
    let blocked = dispatch(&mut closed, &closed_host, std::slice::from_ref(&effect));
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.notifications.borrow().is_empty());
    assert!(db::get_agent_node_by_id(closed_agent.id).is_ok());
    assert_eq!(step_agent(closed.run_id, "spawn"), Some(closed_agent.id));

    let scratch = Scratch::new();
    let agent = scratch.agent();
    let mut open = scratch.start(
        graph,
        vec![
            running_step("spawn", Some(agent.id)),
            running_step("close", None),
        ],
        &[],
        CircuitContext::new(),
        None,
    );
    let host = FakeHost::default();
    let pass = dispatch(&mut open, &host, &[effect]);
    assert!(pass.outcomes.is_empty());
    assert!(
        host.notifications.borrow().is_empty(),
        "a clean close does not warn: {:?}",
        host.notifications.borrow()
    );
    assert!(db::get_agent_node_by_id(agent.id).is_err());
    assert_eq!(step_agent(open.run_id, "spawn"), None);
    assert!(open.view.step("spawn").unwrap().agent_node_id.is_none());
}

#[test]
fn notify_effect_emits_only_while_the_gate_is_open() {
    let graph = one_node(
        "note",
        CircuitNodeKind::Notify {
            message: "shipped".into(),
        },
    );
    let effect = Effect::Notify {
        message: "shipped".into(),
    };
    let mut closed = Scratch::new().start(
        graph.clone(),
        vec![running_step("note", None)],
        &[],
        CircuitContext::new(),
        Some("cancelled"),
    );
    let closed_host = FakeHost::default();
    let blocked = dispatch(&mut closed, &closed_host, std::slice::from_ref(&effect));
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.notifications.borrow().is_empty());

    let mut open = Scratch::new().start(
        graph,
        vec![running_step("note", None)],
        &[],
        CircuitContext::new(),
        None,
    );
    let host = FakeHost::default();
    let pass = dispatch(&mut open, &host, &[effect]);
    assert!(pass.outcomes.is_empty());
    assert_eq!(
        host.notifications.borrow().as_slice(),
        &[(open.run_id, "shipped".into(), "info".into(),)]
    );
    assert_eq!(effect_rows(open.run_id), 0);
}

fn budgeted_world(retry: bool) -> (World, i64) {
    let scratch = Scratch::new();
    let agent = scratch.agent();
    let mut graph = one_node(
        "work",
        CircuitNodeKind::SpawnAgentNode {
            prompt: "work".into(),
            name: None,
            provider: None,
            model: None,
            effort: None,
            extra_args: None,
            timeout_seconds: Some(60),
        },
    );
    if retry {
        graph.nodes.push(CircuitNode {
            id: "retry".into(),
            kind: CircuitNodeKind::RetryLimit { max_retries: 2 },
        });
        graph.edges = vec![
            CircuitEdge {
                from: "work".into(),
                to: "retry".into(),
                condition: EdgeCondition::OnOutcome(StepOutcome::Failed),
            },
            CircuitEdge {
                from: "retry".into(),
                to: "work".into(),
                condition: Default::default(),
            },
        ];
    }
    let world = scratch.start(
        graph,
        vec![running_step("work", Some(agent.id))],
        &[],
        CircuitContext::new(),
        None,
    );
    insert_standin(&PROCESS_REGISTRY, agent.id);
    (world, agent.id)
}

fn settle(world: &mut World, host: &FakeHost, event: &CircuitEvent) {
    let (transition, _) = persist_effect_outcome(world.run_id, &mut world.view, event)
        .expect("the transition commits");
    let outcomes = dispatch(world, host, &transition.effects).outcomes;
    let active = &world.active;
    drain_effect_outcomes(
        world.run_id,
        &mut world.view,
        outcomes,
        &mut |view, effects| {
            dispatch_effects(host, active, view, effects, None).map(|pass| pass.outcomes)
        },
        &mut |_, _, _| {},
    )
    .expect("the outcomes commit");
}

fn poll_waits(world: &mut World, host: &FakeHost, now_ms: i64) {
    let mut events = Vec::new();
    observe_waits_with(&world.view, &mut events, now_ms, |_, _| {
        Some(WaitObservation {
            progress: Some(format!("report-{now_ms}")),
            observed: true,
            yielded: false,
            yielded_budget_ms: YIELDED_WAIT_MS,
            active_budget_ms: ACTIVE_WAIT_MS,
            stalled_task_id: None,
            fence: None,
        })
    });
    for event in &events {
        settle(world, host, event);
    }
}

fn restart(world: &mut World) {
    world.active = db::list_active_circuit_runs()
        .unwrap()
        .into_iter()
        .find(|active| active.run.id == world.run_id)
        .expect("the run is still active");
    let RunPayload::Ready { graph, context } = load_run_payload(&world.active) else {
        panic!("the stored run is readable");
    };
    let mut context = context.runtime();
    let revision = fenced_history_revision(&world.active.run).unwrap();
    context.set("evidence.revision", revision.to_string());
    world.view = RunView {
        run_id: world.run_id,
        graph,
        state: RunState::Running,
        context,
        steps: load_steps(world.run_id).unwrap(),
    };
}

fn work_row(run_id: i64) -> crate::models::AutopilotCircuitRunStep {
    db::list_circuit_run_steps(run_id)
        .unwrap()
        .into_iter()
        .find(|step| step.node_id == "work")
        .unwrap()
}

#[test]
fn a_step_out_of_budget_is_retried_only_after_its_agent_has_stopped() {
    let (mut world, agent) = budgeted_world(true);
    let host = FakeHost::default();
    *host.stop_error.borrow_mut() = Some("access denied".into());
    poll_waits(&mut world, &host, 0);
    assert!(host.stopped.borrow().is_empty());
    for (now_ms, stops) in [(60_000, 1), (70_000, 2)] {
        poll_waits(&mut world, &host, now_ms);
        let step = work_row(world.run_id);
        assert_eq!((step.status.as_str(), step.attempt), ("running", 1));
        let error = step.error_message.unwrap();
        assert!(error.contains("access denied"), "{error}");
        assert_eq!(host.stopped.borrow().len(), stops);
        restart(&mut world);
    }
    assert!(PROCESS_REGISTRY.is_alive(&agent));

    *host.stop_error.borrow_mut() = None;
    poll_waits(&mut world, &host, 80_000);
    assert!(!PROCESS_REGISTRY.is_alive(&agent));
    let step = work_row(world.run_id);
    assert_eq!((step.status.as_str(), step.attempt), ("pending_slot", 2));
    assert_eq!(step.agent_node_id, Some(agent));
    let reason: String = db::read_conn()
        .unwrap()
        .query_row(
            "SELECT detail FROM circuit_run_history
             WHERE run_id=?1 AND node_id='work' AND attempt=1 AND kind='checkpoint_reason'",
            [world.run_id],
            |row| row.get(0),
        )
        .expect("the reason of the first attempt outlives its retry");
    assert!(reason.contains("step budget is 1 minute"), "{reason}");
    assert!(reason.contains("was stopped"), "{reason}");

    assert!(host.spawns.borrow().is_empty());
    restart(&mut world);
    settle(
        &mut world,
        &host,
        &CircuitEvent::Tick(Capacity {
            agent_free_slots: 1,
        }),
    );
    assert_eq!(host.spawns.borrow().len(), 1);
}

#[test]
fn a_run_without_a_retry_fails_only_after_its_overdue_agent_has_stopped() {
    let (mut world, agent) = budgeted_world(false);
    let host = FakeHost::default();
    *host.stop_error.borrow_mut() = Some("access denied".into());
    poll_waits(&mut world, &host, 0);
    poll_waits(&mut world, &host, 60_000);
    let state = |run_id| db::get_circuit_run(run_id).unwrap().unwrap().state;
    assert_eq!(state(world.run_id), "running");

    *host.stop_error.borrow_mut() = None;
    poll_waits(&mut world, &host, 70_000);
    assert!(!PROCESS_REGISTRY.is_alive(&agent));
    assert_eq!(state(world.run_id), "failed");
    let step = work_row(world.run_id);
    assert_eq!(step.status, "failed");
    assert!(step.error_message.unwrap().contains("was stopped"));
}

#[test]
fn an_overdue_agent_is_left_alone_once_its_run_is_cancelled() {
    let (mut world, agent) = budgeted_world(false);
    let host = FakeHost::default();
    poll_waits(&mut world, &host, 0);
    db::set_circuit_run_state(world.run_id, "cancelled").unwrap();
    let pass = dispatch(
        &mut world,
        &host,
        &[Effect::StopAgent {
            node_id: "work".into(),
            agent_node_id: agent,
        }],
    );
    assert!(pass.outcomes.is_empty());
    assert!(host.stopped.borrow().is_empty());
    PROCESS_REGISTRY.kill_session(agent);
}

#[test]
fn an_overdue_agent_that_is_still_starting_is_not_called_stopped() {
    let scratch = Scratch::new();
    let agent = scratch.agent().id;
    let claim = db::claim_agent_spawn(agent).unwrap().unwrap();
    assert!(spawn::stop_overdue_agent(agent)
        .unwrap_err()
        .contains("still starting"));
    db::release_agent_spawn(agent, &claim, true).unwrap();
    insert_standin(&PROCESS_REGISTRY, agent);
    spawn::stop_overdue_agent(agent).unwrap();
    assert!(!PROCESS_REGISTRY.is_alive(&agent));
}

#[test]
fn github_effect_claims_then_records_an_uncertain_dispatch() {
    let graph = one_node(
        "label",
        CircuitNodeKind::GithubAction {
            action: GithubActionKind::AddLabel,
            open_pr_policy: None,
            label: Some("triaged".into()),
            comment: None,
        },
    );
    let effect = Effect::CallGithub {
        node_id: "label".into(),
        action: GithubActionKind::AddLabel,
        label: Some("triaged".into()),
        comment: None,
    };
    let mut closed = Scratch::new().start(
        graph.clone(),
        vec![running_step("label", None)],
        &[intent("label", EffectKind::Github)],
        CircuitContext::new(),
        Some("cancelled"),
    );
    let closed_host = FakeHost::default();
    let blocked = dispatch(&mut closed, &closed_host, std::slice::from_ref(&effect));
    assert!(blocked.outcomes.is_empty());
    assert!(closed_host.pr_ready.borrow().is_empty());
    assert_eq!(
        effect_state(closed.run_id, "label", "github").as_deref(),
        Some("intent")
    );

    let mut open = Scratch::new().start(
        graph,
        vec![running_step("label", None)],
        &[intent("label", EffectKind::Github)],
        CircuitContext::new(),
        None,
    );
    let host = FakeHost::default();
    let pass = dispatch(&mut open, &host, &[effect]);
    assert!(host.pr_ready.borrow().is_empty());
    assert_eq!(
        effect_state(open.run_id, "label", "github").as_deref(),
        Some("possible_dispatch")
    );
    let [CircuitEvent::EffectUncertain {
        node_id,
        attempt: 1,
        reason,
    }] = &pass.outcomes[..]
    else {
        panic!("expected one uncertain outcome, got {:?}", pass.outcomes);
    };
    assert_eq!(node_id, "label");
    assert!(
        reason.contains("git error")
            || reason.contains("no `origin` remote")
            || reason.contains("isn't a GitHub URL"),
        "missing origin fails before a GitHub client is built: {reason}"
    );
}

#[test]
fn inject_pty_types_nothing_into_freebuff() {
    let scratch = Scratch::new();
    let store = crate::preferences::PreferencesStore::new(scratch.dir.path().join("app-data"));
    let agent = scratch.agent_on("freebuff");
    db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
    let mut context = CircuitContext::new();
    context.set("source.agent_id", agent.id.to_string());
    let mut world = scratch.start(
        one_node(
            "inject",
            CircuitNodeKind::InjectPty {
                prompt: "follow up".into(),
                target_node_id: Some("$source".into()),
            },
        ),
        vec![running_step("inject", None)],
        &[intent("inject", EffectKind::Prompt)],
        context,
        None,
    );
    let host = FakeHost::default();
    *host.input_stamp_value.borrow_mut() = Some("stamp-1".into());
    let refused = dispatch_effects_from(
        &store,
        &host,
        &world.active,
        &mut world.view,
        &[Effect::InjectPty {
            node_id: "inject".into(),
            prompt: "follow up".into(),
            target_node_id: Some("$source".into()),
        }],
        None,
    )
    .err()
    .expect("a Circuit prompt into Freebuff is refused");
    assert!(
        refused.contains("Freebuff") && refused.contains("type"),
        "{refused}"
    );
    assert!(host.prompts.borrow().is_empty());
}

#[test]
fn a_prompt_with_no_free_input_box_stays_owed_and_is_sent_on_a_later_pass() {
    let scratch = Scratch::new();
    let agent = scratch.agent();
    db::update_agent_node_status(agent.id, SessionStatus::Ready).unwrap();
    let mut context = CircuitContext::new();
    context.set("source.agent_id", agent.id.to_string());
    let mut world = scratch.start(
        one_node(
            "inject",
            CircuitNodeKind::InjectPty {
                prompt: "merge it".into(),
                target_node_id: Some("$source".into()),
            },
        ),
        vec![running_step("inject", None)],
        &[intent("inject", EffectKind::Prompt)],
        context,
        None,
    );
    let effects = [Effect::InjectPty {
        node_id: "inject".into(),
        prompt: "merge it".into(),
        target_node_id: Some("$source".into()),
    }];
    let host = FakeHost::default();
    let undispatched =
        |run_id| db::circuit::evidence::prompt_undispatched(run_id, "inject", 1).unwrap();
    let held = dispatch(&mut world, &host, &effects);
    assert!(held.outcomes.is_empty(), "{:?}", held.outcomes);
    assert!(host.prompts.borrow().is_empty());
    assert!(undispatched(world.run_id));
    assert!(!history_kinds(world.run_id).contains(&"prompt_submitted".to_string()));

    *host.input_stamp_value.borrow_mut() = Some("stamp-1".into());
    let sent = dispatch(&mut world, &host, &effects);
    assert!(matches!(
        &sent.outcomes[..],
        [CircuitEvent::PromptDelivered { .. }]
    ));
    assert!(!undispatched(world.run_id));
}

#[test]
fn a_result_reminder_reaches_a_borrowed_source_but_a_plain_continuation_does_not() {
    for (reminder, delivered) in [(true, 1), (false, 0)] {
        let scratch = Scratch::new();
        let agent = scratch.agent();
        let mut context = claimed_delivery(agent.id, "continuation", None);
        context.set("source.agent_id", agent.id.to_string());
        if reminder {
            for field in ["stamp", "revision"] {
                let value = context
                    .get(&format!("node.spawn.continuation.{field}"))
                    .unwrap()
                    .to_string();
                context.set(&format!("node.spawn.result_reminder_{field}"), value);
            }
        }
        let mut world = scratch.start(
            one_node("spawn", spawn_kind()),
            vec![running_step("spawn", Some(agent.id))],
            &[],
            context,
            None,
        );
        let host = ready_host();
        dispatch(
            &mut world,
            &host,
            &[Effect::ContinueAgentTurn {
                node_id: "spawn".into(),
                target_agent_id: agent.id,
                prompt: "save the result".into(),
            }],
        );
        assert_eq!(host.prompts.borrow().len(), delivered, "{reminder}");
    }
}

fn registered_agent(scratch: &Scratch, status: &str, id: i64) -> i64 {
    let agent = scratch.agent();
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET id=?1,cli_session_id='held-session',session_started_at=1,status=?3 WHERE id=?2",
            rusqlite::params![id, agent.id, status],
        )
        .unwrap();
    crate::agent::process::testing::insert_standin(&crate::agent::process::PROCESS_REGISTRY, id);
    id
}

#[test]
fn a_prompt_is_held_while_the_agent_is_asking_a_person() {
    use crate::agent::session_lifecycle::{
        HookSignalDetail, LifecycleChangedPayload, LifecycleKind,
    };
    use crate::circuit::observation::CircuitObservationBlocker;
    let scratch = Scratch::new();
    let agent = registered_agent(&scratch, "awaiting_input", -731_001);
    assert_eq!(super::super::readiness::prompt_blocker(agent), None);
    let request = LifecycleChangedPayload::new(
        agent,
        LifecycleKind::PermissionRequested,
        SessionStatus::AwaitingInput,
        &HookSignalDetail::default(),
        "approve the command",
    );
    db::write_conn()
        .execute(
            "UPDATE agent_nodes SET lifecycle_snapshot=?2 WHERE id=?1",
            rusqlite::params![agent, serde_json::to_string(&request).unwrap()],
        )
        .unwrap();
    assert_eq!(
        super::super::readiness::prompt_blocker(agent),
        Some(CircuitObservationBlocker::HumanResponseRequired)
    );
}

#[test]
fn a_lost_turn_end_is_recovered_over_a_draft_but_not_after_newer_input() {
    use crate::agent::process::PROCESS_REGISTRY;
    use crate::agent::session_lifecycle::{
        recover_turn_completed, testing::RecordingSink, CircuitTurnRecovery, HookSignalDetail,
    };
    let scratch = Scratch::new();
    let agent = registered_agent(&scratch, "running", -731_002);
    let graph = one_node(
        "gate",
        CircuitNodeKind::AwaitAgentTurn {
            target_node_id: Some("$source".into()),
        },
    );
    let mut context = CircuitContext::new();
    context.set("source.agent_id", agent.to_string());
    let world = scratch.start(
        graph.clone(),
        vec![running_step("gate", None)],
        &[],
        context,
        None,
    );
    let fence = db::agent_node::CircuitRecoveryFence {
        run_id: world.run_id,
        step_id: "gate".into(),
        attempt: 1,
        agent_node_id: agent,
        graph,
    };
    let stamp = db::agent_turn_stamp(agent).unwrap().unwrap();
    let recover = |input: &str| {
        recover_turn_completed(
            &RecordingSink::default(),
            agent,
            &HookSignalDetail::default(),
            &CircuitTurnRecovery {
                stamp: &stamp,
                input,
                observed_at_ms: chrono::Utc::now().timestamp_millis(),
                fence: &fence,
                cancelled: &std::sync::atomic::AtomicBool::new(false),
            },
        )
        .unwrap()
    };
    PROCESS_REGISTRY.write_input(agent, b"half a thou").unwrap();
    let earlier = PROCESS_REGISTRY.claim_report_input(agent).unwrap();
    PROCESS_REGISTRY.write_input(agent, b"ght").unwrap();
    assert!(
        !recover(&earlier),
        "newer typing invalidates the observation"
    );
    assert!(recover(
        &PROCESS_REGISTRY.claim_report_input(agent).unwrap()
    ));
    assert_eq!(
        db::get_agent_node_by_id(agent).unwrap().status,
        SessionStatus::Ready
    );
}
