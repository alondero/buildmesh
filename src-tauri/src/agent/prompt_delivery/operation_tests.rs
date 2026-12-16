use super::*;
use crate::agent::provider::adapters::{AGY, ANTHROPIC, CODEX, DEVIN, MUSE, PERCH};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;

enum Event {
    Output(String),
    HumanInput,
    Replacement,
    Exit,
    Receipt,
    Cancel,
}

struct ScriptedIo {
    start: Instant,
    elapsed: Cell<Duration>,
    alive: Cell<bool>,
    stamp: Cell<u64>,
    output: OutputObservation,
    events: RefCell<VecDeque<(Duration, Event)>>,
    refusals: RefCell<VecDeque<InputWriteError>>,
    writes: RefCell<Vec<Vec<u8>>>,
    receipt: Cell<Option<bool>>,
    acknowledge: Cell<bool>,
    current: Cell<bool>,
}

impl ScriptedIo {
    fn new(events: Vec<(u64, Event)>) -> Self {
        Self {
            start: Instant::now(),
            elapsed: Cell::new(Duration::ZERO),
            alive: Cell::new(true),
            stamp: Cell::new(0),
            output: OutputObservation::default(),
            events: RefCell::new(
                events
                    .into_iter()
                    .map(|(ms, event)| (Duration::from_millis(ms), event))
                    .collect(),
            ),
            refusals: RefCell::new(VecDeque::new()),
            writes: RefCell::new(Vec::new()),
            receipt: Cell::new(None),
            acknowledge: Cell::new(false),
            current: Cell::new(true),
        }
    }

    fn run(
        &self,
        adapter: &dyn AgentProvider,
        prompt: &PreparedPrompt,
        mode: DeliveryMode,
        observation: ObservationRequirement,
    ) -> DeliveryOutcome {
        execute(
            self,
            adapter,
            &DeliveryRequest {
                prompt,
                mode,
                observation,
                expected_input: Some("0"),
                still_current: &|| Ok(self.current.get()),
            },
            "0".into(),
        )
    }
}

impl DeliveryIo for ScriptedIo {
    fn now(&self) -> Instant {
        self.start + self.elapsed.get()
    }
    fn sleep(&self, duration: Duration) {
        self.elapsed.set(self.elapsed.get() + duration);
        loop {
            let next = self.events.borrow().front().map(|(at, _)| *at);
            if next.is_none_or(|at| at > self.elapsed.get()) {
                break;
            }
            let (_, event) = self.events.borrow_mut().pop_front().unwrap();
            match event {
                Event::Output(text) => self.output.record(&text, self.now()),
                Event::HumanInput | Event::Replacement => self.stamp.set(self.stamp.get() + 100),
                Event::Exit => self.alive.set(false),
                Event::Receipt => self.receipt.set(Some(true)),
                Event::Cancel => self.current.set(false),
            }
        }
    }
    fn alive(&self) -> bool {
        self.alive.get()
    }
    fn input_is_current(&self, stamp: &str) -> bool {
        stamp == self.stamp.get().to_string()
    }
    fn write(&self, bytes: &[u8], stamp: &str) -> Result<Option<String>, InputWriteError> {
        if !self.input_is_current(stamp) {
            return Ok(None);
        }
        if let Some(error) = self.refusals.borrow_mut().pop_front() {
            return Err(error);
        }
        self.writes.borrow_mut().push(bytes.to_vec());
        self.stamp.set(self.stamp.get() + 1);
        if bytes == b"\r" && self.acknowledge.get() {
            self.output.record("working", self.now());
        }
        Ok(Some(self.stamp.get().to_string()))
    }
    fn activity(&self) -> observation::Activity {
        self.output.activity(self.now())
    }
    fn output(&self, since: u64) -> observation::Snapshot {
        self.output.snapshot(since, self.now())
    }
    fn raw_output(&self, since: u64) -> String {
        self.output.raw_snapshot(since)
    }
    fn receipt_observation(&self) -> Option<ReceiptObservation> {
        self.receipt.get().map(|accepted| {
            if accepted {
                ReceiptObservation::Accepted
            } else {
                ReceiptObservation::AuthoritativePending
            }
        })
    }
}

#[test]
fn perch_startup_readiness_uses_the_raw_bracketed_paste_mode() {
    let prompt = PreparedPrompt::for_adapter(1, &PERCH, "one\ntwo");
    let io = ScriptedIo::new(vec![
        (250, Event::Output("splash\x1b[?2004h".into())),
        (700, Event::Output("[Pasted text #1]".into())),
    ]);
    io.acknowledge.set(true);
    let result = io.run(
        &PERCH,
        &prompt,
        DeliveryMode::VerifiedStartup,
        ObservationRequirement::Required,
    );
    assert_eq!(result.stop, None, "{result:?}");
    assert_eq!(
        io.writes.borrow()[0],
        b"\x1b[200~one\rtwo\x1b[201~".to_vec(),
        "the composer readiness mode must gate the bracketed prompt paste"
    );
}

#[test]
fn startup_readiness_uses_stripped_output_for_text_markers() {
    for (adapter, styled) in [
        (
            &CODEX as &dyn AgentProvider,
            "boot Ask Codex to do [1manything[0m",
        ),
        (
            &DEVIN as &dyn AgentProvider,
            "boot Ask Devin to build [1mfeatures[0m",
        ),
    ] {
        let prompt = PreparedPrompt::for_adapter(1, adapter, "work");
        let io = ScriptedIo::new(vec![(250, Event::Output(styled.into()))]);
        io.acknowledge.set(true);
        let result = io.run(
            adapter,
            &prompt,
            DeliveryMode::VerifiedStartup,
            ObservationRequirement::Required,
        );
        assert_eq!(result.stop, None, "{result:?}");
        assert!(!io.writes.borrow().is_empty());
    }
}

#[test]
fn startup_handover_and_later_turn_transform_the_same_text_once() {
    let raw = "first\r\nsecond\nthird\rfourth";
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, raw);
    assert_eq!(prompt.text(), "first\rsecond\rthird\rfourth");
    for mode in [
        DeliveryMode::OrdinaryStartup,
        DeliveryMode::VerifiedStartup,
        DeliveryMode::LaterTurn,
    ] {
        let io = ScriptedIo::new(vec![
            (250, Event::Output("› Ask Codex to do anything".into())),
            (2_000, Event::Output("[Pasted Content 25 chars]".into())),
        ]);
        io.acknowledge.set(true);
        let observation = if mode == DeliveryMode::OrdinaryStartup {
            ObservationRequirement::Unobserved
        } else {
            ObservationRequirement::Required
        };
        let result = io.run(&CODEX, &prompt, mode, observation);
        assert_eq!(result.stop, None, "{mode:?}: {result:?}");
        assert_eq!(
            *io.writes.borrow(),
            vec![
                b"\x1b[200~first\rsecond\rthird\rfourth\x1b[201~".to_vec(),
                b"\r".to_vec(),
                b"\r".to_vec()
            ]
        );
        assert_eq!(
            result.progress,
            if observation == ObservationRequirement::Required {
                DeliveryProgress::EnterAcknowledged { attempts: 1 }
            } else {
                DeliveryProgress::EnterSent { attempts: 1 }
            }
        );
    }
}

#[test]
fn automatic_prefill_sends_no_enter_and_staged_prefill_requires_echo_and_quiet() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "Please review this complete task");
    let auto = ScriptedIo::new(vec![]);
    assert_eq!(
        auto.run(
            &CODEX,
            &prompt,
            DeliveryMode::AutoSubmitted,
            ObservationRequirement::Required
        )
        .progress,
        DeliveryProgress::AutoSubmitted
    );
    assert!(auto.writes.borrow().is_empty());
    let io = ScriptedIo::new(vec![
        (500, Event::Output("Do you trust this workspace?".into())),
        (5_000, Event::Output(prompt.text().into())),
    ]);
    io.acknowledge.set(true);
    assert_eq!(
        io.run(
            &CODEX,
            &prompt,
            DeliveryMode::Prefilled,
            ObservationRequirement::Required
        )
        .progress,
        DeliveryProgress::EnterAcknowledged { attempts: 1 }
    );
    assert_eq!(*io.writes.borrow(), vec![b"\r".to_vec(), b"\r".to_vec()]);
    assert!(io.elapsed.get() >= Duration::from_millis(6_500));
}

#[test]
fn takeover_before_paste_between_paste_and_enter_and_during_retry_stops_writes() {
    let prompt = PreparedPrompt::for_adapter(1, &ANTHROPIC, "two\nlines");
    for (mode, events, expected_writes) in [
        (
            DeliveryMode::OrdinaryStartup,
            vec![(250, Event::HumanInput)],
            0,
        ),
        (DeliveryMode::LaterTurn, vec![(500, Event::HumanInput)], 1),
    ] {
        let io = ScriptedIo::new(events);
        let result = io.run(
            &ANTHROPIC,
            &prompt,
            mode,
            ObservationRequirement::Unobserved,
        );
        assert_eq!(result.stop, Some(DeliveryStop::Superseded));
        assert_eq!(io.writes.borrow().len(), expected_writes);
    }
    let io = ScriptedIo::new(vec![(4_000, Event::HumanInput)]);
    let result = io.run(
        &ANTHROPIC,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(result.stop, Some(DeliveryStop::Superseded));
    assert_eq!(
        *io.writes.borrow(),
        vec![
            injection_payload(prompt.text()).into_bytes(),
            b"\r".to_vec()
        ]
    );
}

#[test]
fn replacement_and_exit_during_readiness_are_distinct() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "do the work");
    for (event, expected) in [
        (Event::Replacement, DeliveryStop::Superseded),
        (Event::Exit, DeliveryStop::ProcessExited),
    ] {
        let io = ScriptedIo::new(vec![(500, event)]);
        let result = io.run(
            &CODEX,
            &prompt,
            DeliveryMode::VerifiedStartup,
            ObservationRequirement::Required,
        );
        assert_eq!(result.stop, Some(expected));
        assert!(io.writes.borrow().is_empty());
    }
}

#[test]
fn backpressure_retries_only_refused_bytes_and_checks_ownership_again() {
    let prompt = PreparedPrompt::for_adapter(1, &ANTHROPIC, "two\nlines");
    let io = ScriptedIo::new(vec![]);
    io.refusals
        .borrow_mut()
        .extend([InputWriteError::Backpressured; 2]);
    assert_eq!(
        io.run(
            &ANTHROPIC,
            &prompt,
            DeliveryMode::LaterTurn,
            ObservationRequirement::Unobserved
        )
        .stop,
        None
    );
    assert_eq!(io.writes.borrow().len(), 3);
    let io = ScriptedIo::new(vec![(40, Event::HumanInput)]);
    io.refusals
        .borrow_mut()
        .push_back(InputWriteError::Backpressured);
    assert_eq!(
        io.run(
            &ANTHROPIC,
            &prompt,
            DeliveryMode::LaterTurn,
            ObservationRequirement::Unobserved
        )
        .stop,
        Some(DeliveryStop::Superseded)
    );
    assert!(io.writes.borrow().is_empty());
    for refusal in [InputWriteError::Closed, InputWriteError::Backpressured] {
        let io = ScriptedIo::new(vec![]);
        io.refusals.borrow_mut().extend([refusal; 5]);
        assert_eq!(
            io.run(
                &ANTHROPIC,
                &prompt,
                DeliveryMode::LaterTurn,
                ObservationRequirement::Unobserved
            )
            .stop,
            Some(DeliveryStop::TransportFailure(refusal))
        );
        assert!(io.writes.borrow().is_empty());
    }
}

#[test]
fn ordinary_startup_requires_output_quiet_and_the_adapter_marker() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "work");
    for events in [
        vec![(3_000, Event::HumanInput)],
        vec![
            (250, Event::Output("still booting".into())),
            (5_000, Event::HumanInput),
        ],
        vec![
            (250, Event::Output("Ask Codex to do anything".into())),
            (1_500, Event::HumanInput),
        ],
        vec![
            (250, Event::Output("Ask Codex to do anything".into())),
            (1_000, Event::Output("redraw".into())),
            (2_250, Event::HumanInput),
        ],
    ] {
        let io = ScriptedIo::new(events);
        let result = io.run(
            &CODEX,
            &prompt,
            DeliveryMode::OrdinaryStartup,
            ObservationRequirement::Unobserved,
        );
        assert_eq!(result.progress, DeliveryProgress::NotStaged);
        assert_eq!(result.stop, Some(DeliveryStop::Superseded));
        assert!(
            io.writes.borrow().is_empty(),
            "startup must still be waiting"
        );
    }
}

#[test]
fn ordinary_startup_stages_once_after_the_last_output_is_quiet() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "work");
    for (events, finished_at) in [
        (
            vec![(250, Event::Output("Ask Codex to do anything".into()))],
            2_750,
        ),
        (
            vec![
                (250, Event::Output("Ask Codex to do anything".into())),
                (1_000, Event::Output("redraw".into())),
            ],
            3_500,
        ),
    ] {
        let io = ScriptedIo::new(events);
        let result = io.run(
            &CODEX,
            &prompt,
            DeliveryMode::OrdinaryStartup,
            ObservationRequirement::Unobserved,
        );
        assert_eq!(result.stop, None);
        assert_eq!(result.progress, DeliveryProgress::EnterSent { attempts: 1 });
        assert_eq!(
            io.elapsed.get(),
            Duration::from_millis(finished_at) + SUBMIT_CONFIRM_WINDOW
        );
        assert_eq!(
            *io.writes.borrow(),
            vec![b"work".to_vec(), b"\r".to_vec(), b"\r".to_vec()]
        );
    }
}

#[test]
fn ordinary_deadline_is_best_effort_and_circuit_deadline_remains_unverified() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "work");
    let ordinary = ScriptedIo::new(vec![]);
    let result = ordinary.run(
        &CODEX,
        &prompt,
        DeliveryMode::OrdinaryStartup,
        ObservationRequirement::Unobserved,
    );
    assert_eq!(result.progress, DeliveryProgress::EnterSent { attempts: 1 });
    assert_eq!(result.stop, None);
    assert_eq!(
        ordinary.elapsed.get(),
        Duration::from_secs(46) + SUBMIT_CONFIRM_WINDOW
    );
    let circuit = ScriptedIo::new(vec![]);
    let result = circuit.run(
        &CODEX,
        &prompt,
        DeliveryMode::VerifiedStartup,
        ObservationRequirement::Required,
    );
    assert!(matches!(result.stop, Some(DeliveryStop::Unverified(_))));
    assert_eq!(circuit.elapsed.get(), Duration::from_secs(300));
    assert!(circuit.writes.borrow().is_empty());
}

#[test]
fn absent_acceptance_is_bounded_and_never_repastes_the_draft() {
    let prompt = PreparedPrompt::for_adapter(1, &ANTHROPIC, "work");
    let io = ScriptedIo::new(vec![]);
    let result = io.run(
        &ANTHROPIC,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(result.progress, DeliveryProgress::EnterSent { attempts: 3 });
    assert!(matches!(result.stop, Some(DeliveryStop::Unverified(_))));
    assert_eq!(result.require_acknowledgement().unwrap_err(),
        "Prompt delivery remained unverified: No acknowledgement followed the bounded Enter attempts; inspect the existing draft before retrying");
    assert_eq!(
        *io.writes.borrow(),
        vec![
            b"work".to_vec(),
            b"\r".to_vec(),
            b"\r".to_vec(),
            b"\r".to_vec()
        ]
    );
}

#[test]
fn codex_canonical_controls_transport_sanitation_and_composer_evidence_stay_bound() {
    let raw = "start\x1b[31m red\x1b[0m\x07\r\nnext\nlast\rend";
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, raw);
    let canonical = prompt.text().to_owned();
    let io = ScriptedIo::new(vec![(
        250,
        Event::Output("[Pasted Content 23 chars]".into()),
    )]);
    io.acknowledge.set(true);
    let result = io.run(
        &CODEX,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(result.stop, None, "{result:?}");
    assert_eq!(prompt.text(), canonical);
    assert_eq!(canonical, "start\x1b[31m red\x1b[0m\x07\rnext\rlast\rend");
    assert_eq!(
        *io.writes.borrow(),
        vec![
            b"\x1b[200~start red\rnext\rlast\rend\x1b[201~".to_vec(),
            b"\r".to_vec(),
            b"\r".to_vec()
        ]
    );
}

#[test]
fn midsize_codex_and_muse_pastes_wait_for_the_tail_through_the_operation() {
    let text = format!(
        "Review this change\n{} final instructions",
        "context ".repeat(70)
    );
    for adapter in [&CODEX as &dyn AgentProvider, &MUSE] {
        let prompt = PreparedPrompt::for_adapter(1, adapter, &text);
        let io = ScriptedIo::new(vec![
            (250, Event::Output("Review this change".into())),
            (10_000, Event::Output(text.clone())),
        ]);
        io.acknowledge.set(true);
        let result = io.run(
            adapter,
            &prompt,
            DeliveryMode::LaterTurn,
            ObservationRequirement::Required,
        );
        assert_eq!(result.stop, None);
        assert!(io.elapsed.get() >= Duration::from_secs(11));
        assert_eq!(io.writes.borrow().len(), 3);
    }
}

#[test]
fn receipt_requirement_ignores_redraw_and_accepts_only_the_receipt() {
    let prompt = PreparedPrompt::for_adapter(1, &MUSE, "review");
    let io = ScriptedIo::new(vec![
        (4_000, Event::Output("redraw".into())),
        (10_000, Event::Receipt),
    ]);
    io.receipt.set(Some(false));
    let result = io.run(
        &MUSE,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(
        result.progress,
        DeliveryProgress::AcceptanceObserved { attempts: 2 }
    );
    assert_eq!(result.stop, None);
}

#[test]
fn live_registry_generation_fences_a_request_even_with_an_independent_output_buffer() {
    let (registry, writes) = crate::agent::process::testing::capturing_registry(-930_120);
    let stamp = registry.input_stamp(-930_120).unwrap();
    let old = registry.get(&-930_120).unwrap();
    let output = Arc::clone(&old.delivery_output);
    registry.kill_session(-930_120);
    let prompt = PreparedPrompt::for_adapter(-930_120, &ANTHROPIC, "work");
    let result = deliver(
        &registry,
        &ANTHROPIC,
        DeliveryRequest {
            prompt: &prompt,
            mode: DeliveryMode::LaterTurn,
            observation: ObservationRequirement::Unobserved,
            expected_input: Some(&stamp),
            still_current: &|| Ok(true),
        },
    );
    assert_eq!(result.stop, Some(DeliveryStop::ProcessExited));
    assert!(writes.try_recv().is_err());
    crate::agent::process::testing::insert_standin(&registry, -930_120);
    let replacement = registry.get(&-930_120).unwrap();
    // The replacement wins after the outer facade selected its process Arc,
    // before a request without an explicit stamp captures input ownership.
    let raced = deliver_to_process(
        &registry,
        &old,
        &ANTHROPIC,
        DeliveryRequest {
            prompt: &prompt,
            mode: DeliveryMode::LaterTurn,
            observation: ObservationRequirement::Unobserved,
            expected_input: None,
            still_current: &|| Ok(true),
        },
    );
    assert_eq!(raced.stop, Some(DeliveryStop::Superseded));
    let result = deliver(
        &registry,
        &ANTHROPIC,
        DeliveryRequest {
            prompt: &prompt,
            mode: DeliveryMode::LaterTurn,
            observation: ObservationRequirement::Required,
            expected_input: Some(&stamp),
            still_current: &|| Ok(true),
        },
    );
    assert_eq!(result.stop, Some(DeliveryStop::Superseded));
    output.on_output("old reader output");
    assert_eq!(output.snapshot(0, Instant::now()).text, "old reader output");
    assert_eq!(
        replacement
            .delivery_output
            .snapshot(0, Instant::now())
            .activity
            .cursor,
        0
    );
    registry.kill_session(-930_120);
}

#[test]
fn durable_cancellation_and_read_failure_never_authorize_a_write() {
    let prompt = PreparedPrompt::for_adapter(1, &ANTHROPIC, "work");
    for current in [Ok(false), Err("attempt lookup unavailable".to_string())] {
        let io = ScriptedIo::new(vec![]);
        let result = execute(
            &io,
            &ANTHROPIC,
            &DeliveryRequest {
                prompt: &prompt,
                mode: DeliveryMode::LaterTurn,
                observation: ObservationRequirement::Required,
                expected_input: Some("0"),
                still_current: &|| current.clone(),
            },
            "0".into(),
        );
        assert_eq!(
            result.stop,
            Some(match current {
                Ok(false) => DeliveryStop::Superseded,
                Err(reason) => DeliveryStop::Unverified(reason),
                _ => unreachable!(),
            })
        );
        assert!(io.writes.borrow().is_empty());
    }
}

#[test]
fn absent_rendered_paste_evidence_leaves_one_staged_prompt_without_enter() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "review\nthis change");
    let io = ScriptedIo::new(vec![(250, Event::Output("irrelevant redraw".into()))]);
    let result = io.run(
        &CODEX,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(result.progress, DeliveryProgress::TextStaged);
    assert!(matches!(result.stop, Some(DeliveryStop::Unverified(_))));
    assert_eq!(io.elapsed.get(), Duration::from_secs(90));
    assert_eq!(
        *io.writes.borrow(),
        vec![injection_payload(prompt.text()).into_bytes()]
    );
}

#[test]
fn split_paste_matching_uses_the_delivery_clock_and_stops_at_its_deadline() {
    let prompt = PreparedPrompt::for_adapter(
        1,
        &CODEX,
        &format!("Review this change\n{}", "x".repeat(1000)),
    );
    let mut io = ScriptedIo::new(vec![(
        250,
        Event::Output("Review this change [Pasted Content 1000 chars]".into()),
    )]);
    // Offset the clock from wall time without depending on the host's uptime.
    io.start += Duration::from_secs(600);
    io.acknowledge.set(true);
    let result = io.run(
        &CODEX,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(
        result.progress,
        DeliveryProgress::EnterAcknowledged { attempts: 1 }
    );
    assert_eq!(result.stop, None);
    assert_eq!(
        io.elapsed.get(),
        Duration::from_millis(1_250) + SUBMIT_CONFIRM_WINDOW
    );
    let deadline = io.now() + Duration::from_secs(1);
    let now = || io.now();
    let rendered = RenderedPastePrompt::new(prompt.text());
    let output = "Review this change [Pasted Content 1000 chars]";
    assert!(rendered.visible_with_budget(output, &mut PasteMatchBudget::with_clock(deadline, &now)));
    io.sleep(Duration::from_secs(1));
    assert!(
        !rendered.visible_with_budget(output, &mut PasteMatchBudget::with_clock(deadline, &now))
    );
}

fn create_agy_receipt_node(path: &str) -> crate::models::AgentNode {
    let mesh = crate::db::create_mesh("agy receipt", path).unwrap();
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "agy reviewer",
        path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "agy",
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

#[test]
fn agy_prefill_receipt_accepts_the_transcript_user_input_after_late_session_capture() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = std::env::temp_dir().join("agy-receipt-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        let prompt =
            "Read and follow the complete task brief in this file: C:/runs/reviewer.prompt.md";
        let receipt = AGY
            .prompt_acceptance_receipt(
                node.id,
                prompt,
                crate::agent::provider::PromptAcceptanceContext::StartupPrefill,
            )
            .unwrap()
            .expect("startup prefill receipt must tolerate late AGY session discovery");
        assert!(!receipt.accepted());

        let session = "4c00ded8-0d87-46ac-9229-72e2989a8d87";
        crate::db::update_cli_session_id(node.id, session).unwrap();
        let logs = gemini_home
            .join("antigravity-cli")
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        let user_record = serde_json::json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": "2026-12-11T20:25:51Z",
            "content": format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>")
        });
        std::fs::write(
            &transcript,
            format!("{}\n", serde_json::to_string(&user_record).unwrap()),
        )
        .unwrap();

        assert!(
            receipt.accepted(),
            "AGY's durable USER_INPUT transcript step proves the prefill was accepted even when the TUI stays quiet"
        );
    });
}

#[test]
fn quiet_agy_prefill_delivery_is_acknowledged_by_the_transcript_receipt() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = std::env::temp_dir().join("agy-quiet-prefill-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        let session = "4c00ded8-0d87-46ac-9229-72e2989a8d87";
        crate::db::update_cli_session_id(node.id, session).unwrap();
        let logs = gemini_home
            .join("antigravity-cli")
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let transcript = logs.join("transcript.jsonl");
        let prompt =
            "Read and follow the complete task brief in this file: C:/runs/reviewer.prompt.md";
        let (registry, writes) = crate::agent::process::testing::capturing_registry(node.id);
        registry
            .get(&node.id)
            .unwrap()
            .delivery_output
            .record(prompt, Instant::now() - Duration::from_millis(1_600));
        let writer = std::thread::spawn({
            let transcript = transcript.clone();
            move || {
                if writes.recv_timeout(Duration::from_secs(5)).is_err() {
                    return;
                }
                let user_record = serde_json::json!({
                    "step_index": 0,
                    "source": "USER_EXPLICIT",
                    "type": "USER_INPUT",
                    "status": "DONE",
                    "created_at": "2026-12-11T20:25:51Z",
                    "content": format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>")
                });
                std::fs::write(
                    &transcript,
                    format!("{}\n", serde_json::to_string(&user_record).unwrap()),
                )
                .unwrap();
            }
        });
        let prepared = PreparedPrompt::for_adapter(node.id, &AGY, prompt);
        let result = deliver(
            &registry,
            &AGY,
            DeliveryRequest {
                prompt: &prepared,
                mode: DeliveryMode::Prefilled,
                observation: ObservationRequirement::Required,
                expected_input: None,
                still_current: &|| Ok(true),
            },
        );
        registry.kill_session(node.id);
        writer.join().unwrap();

        assert_eq!(result.stop, None, "{result:?}");
        assert_eq!(
            result.progress,
            DeliveryProgress::AcceptanceObserved { attempts: 1 }
        );
    });
}

#[test]
fn quiet_agy_prefill_delivery_discovers_the_session_from_the_acceptance_transcript() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-discovered-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        let session = "79b18ed4-fc58-4f0e-a5f2-c1b8a5e4d301";
        let logs = gemini_home
            .join("antigravity-cli")
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs");
        let transcript = logs.join("transcript.jsonl");
        let prompt =
            "Read and follow the complete task brief in this file: C:/runs/reviewer.prompt.md";
        let (registry, writes) = crate::agent::process::testing::capturing_registry(node.id);
        registry
            .get(&node.id)
            .unwrap()
            .delivery_output
            .record(prompt, Instant::now() - Duration::from_millis(1_600));
        let writer = std::thread::spawn({
            let prompt = prompt.to_owned();
            move || loop {
                match writes.recv_timeout(Duration::from_secs(5)) {
                    Ok(_) => {
                        std::fs::create_dir_all(&logs).unwrap();
                        let user_record = serde_json::json!({
                            "step_index": 0,
                            "source": "USER_EXPLICIT",
                            "type": "USER_INPUT",
                            "status": "DONE",
                            "created_at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                            "content": format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>")
                        });
                        std::fs::write(
                            &transcript,
                            format!("{}\n", serde_json::to_string(&user_record).unwrap()),
                        )
                        .unwrap();
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
        let prepared = PreparedPrompt::for_adapter(node.id, &AGY, prompt);
        let result = deliver(
            &registry,
            &AGY,
            DeliveryRequest {
                prompt: &prepared,
                mode: DeliveryMode::Prefilled,
                observation: ObservationRequirement::Required,
                expected_input: None,
                still_current: &|| Ok(true),
            },
        );
        registry.kill_session(node.id);
        writer.join().unwrap();

        assert_eq!(result.stop, None, "{result:?}");
        assert_eq!(
            result.progress,
            DeliveryProgress::AcceptanceObserved { attempts: 1 }
        );
    });
}

#[test]
fn unarmed_agy_prefill_receipt_still_allows_fresh_terminal_acknowledgement() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-terminal-acknowledged-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        let prompt =
            "Read and follow the complete task brief in this file: C:/runs/reviewer.prompt.md";
        let (registry, writes) = crate::agent::process::testing::capturing_registry(node.id);
        let output = std::sync::Arc::clone(&registry.get(&node.id).unwrap().delivery_output);
        output.record(prompt, Instant::now() - Duration::from_millis(1_600));
        let writer = std::thread::spawn(move || loop {
            match writes.recv_timeout(Duration::from_secs(5)) {
                Ok(_) => output.record("agent is working", Instant::now()),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        });
        let prepared = PreparedPrompt::for_adapter(node.id, &AGY, prompt);
        let result = deliver(
            &registry,
            &AGY,
            DeliveryRequest {
                prompt: &prepared,
                mode: DeliveryMode::Prefilled,
                observation: ObservationRequirement::Required,
                expected_input: None,
                still_current: &|| Ok(true),
            },
        );
        registry.kill_session(node.id);
        writer.join().unwrap();

        assert_eq!(result.stop, None, "{result:?}");
        assert_eq!(
            result.progress,
            DeliveryProgress::EnterAcknowledged { attempts: 1 }
        );
    });
}

#[test]
fn unmatched_armed_agy_prefill_receipt_still_allows_fresh_terminal_acknowledgement() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-wrongly-armed-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        crate::db::update_cli_session_id(node.id, "315e3291-f6cc-4710-a528-81f9eb42621d").unwrap();
        let prompt =
            "Read and follow the complete task brief in this file: C:/runs/reviewer.prompt.md";
        let (registry, writes) = crate::agent::process::testing::capturing_registry(node.id);
        let output = std::sync::Arc::clone(&registry.get(&node.id).unwrap().delivery_output);
        output.record(prompt, Instant::now() - Duration::from_millis(1_600));
        let writer = std::thread::spawn(move || loop {
            match writes.recv_timeout(Duration::from_secs(5)) {
                Ok(_) => output.record("agent is working", Instant::now()),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        });
        let prepared = PreparedPrompt::for_adapter(node.id, &AGY, prompt);
        let result = deliver(
            &registry,
            &AGY,
            DeliveryRequest {
                prompt: &prepared,
                mode: DeliveryMode::Prefilled,
                observation: ObservationRequirement::Required,
                expected_input: None,
                still_current: &|| Ok(true),
            },
        );
        registry.kill_session(node.id);
        writer.join().unwrap();

        assert_eq!(result.stop, None, "{result:?}");
        assert_eq!(
            result.progress,
            DeliveryProgress::EnterAcknowledged { attempts: 1 }
        );
    });
}

#[test]
fn restarted_agy_prefill_discovery_ignores_a_pre_restart_transcript() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-restarted-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        crate::db::write_conn()
            .execute(
                "UPDATE agent_nodes SET created_at = '2026-12-10T00:00:00Z' WHERE id = ?1",
                rusqlite::params![node.id],
            )
            .unwrap();
        crate::db::clear_cli_session_id(node.id).unwrap();
        let session = "93f836b1-ca83-4aea-9f7f-9cf8c028cfc9";
        let logs = gemini_home
            .join("antigravity-cli")
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let prompt = "Continue the restarted task";
        let user_record = serde_json::json!({
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "created_at": (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "content": format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>")
        });
        std::fs::write(
            logs.join("transcript.jsonl"),
            format!("{}\n", serde_json::to_string(&user_record).unwrap()),
        )
        .unwrap();

        let receipt = AGY
            .prompt_acceptance_receipt(
                node.id,
                prompt,
                crate::agent::provider::PromptAcceptanceContext::StartupPrefill,
            )
            .unwrap()
            .expect("startup prefill receipt");
        assert!(
            !receipt.accepted(),
            "a transcript written before this session restart is not acceptance evidence for the new process"
        );
    });
}

#[test]
fn startup_agy_prefill_receipt_remains_advisory_before_acceptance() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-advisory-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        crate::db::update_cli_session_id(node.id, "315e3291-f6cc-4710-a528-81f9eb42621d").unwrap();
        let receipt = AGY
            .prompt_acceptance_receipt(
                node.id,
                "work on the startup task",
                crate::agent::provider::PromptAcceptanceContext::StartupPrefill,
            )
            .unwrap()
            .expect("startup prefill receipt");

        assert!(
            !receipt.authoritative(),
            "a best-effort startup identity is positive evidence only until the prompt itself matches"
        );
    });
}

#[test]
fn agy_established_turn_without_captured_identity_falls_back_to_terminal_acknowledgement() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-missing-identity-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);

        let receipt = AGY.prompt_acceptance_receipt(
            node.id,
            "follow up",
            crate::agent::provider::PromptAcceptanceContext::EstablishedTurn,
        );

        assert!(
            matches!(receipt, Ok(None)),
            "missing best-effort AGY identity must leave the ordinary terminal acknowledgement path available"
        );
    });
}

#[test]
fn agy_established_turn_with_missing_transcripts_still_allows_fresh_terminal_acknowledgement() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-missing-transcripts-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        crate::db::update_cli_session_id(node.id, "315e3291-f6cc-4710-a528-81f9eb42621d").unwrap();
        let prompt = "follow up on the existing turn";
        let (registry, writes) = crate::agent::process::testing::capturing_registry(node.id);
        let output = std::sync::Arc::clone(&registry.get(&node.id).unwrap().delivery_output);
        let writer = std::thread::spawn(move || loop {
            match writes.recv_timeout(Duration::from_secs(5)) {
                Ok(bytes) if bytes == b"\r" => output.record("agent is working", Instant::now()),
                Ok(bytes) => {
                    let echo = String::from_utf8_lossy(&bytes).into_owned();
                    output.record(&echo, Instant::now());
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        });
        let prepared = PreparedPrompt::for_adapter(node.id, &AGY, prompt);
        let result = deliver(
            &registry,
            &AGY,
            DeliveryRequest {
                prompt: &prepared,
                mode: DeliveryMode::LaterTurn,
                observation: ObservationRequirement::Required,
                expected_input: None,
                still_current: &|| Ok(true),
            },
        );
        registry.kill_session(node.id);
        writer.join().unwrap();

        assert_eq!(result.stop, None, "{result:?}");
        assert_eq!(
            result.progress,
            DeliveryProgress::EnterAcknowledged { attempts: 1 }
        );
    });
}

#[test]
fn agy_receipt_accepts_the_full_transcript_when_the_short_transcript_truncates_the_prompt() {
    let _db = crate::db::test_support::isolated();
    let _env_guard = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temp = tempfile::TempDir::new().unwrap();
    let gemini_home = temp.path().join("gemini");
    crate::env::with_env_vars(&[("GEMINI_HOME", Some(gemini_home.as_os_str()))], || {
        let path = temp.path().join("agy-long-prompt-node");
        let path = path.to_string_lossy().to_string();
        let node = create_agy_receipt_node(&path);
        let session = "4c00ded8-0d87-46ac-9229-72e2989a8d87";
        crate::db::update_cli_session_id(node.id, session).unwrap();
        let logs = gemini_home
            .join("antigravity-cli")
            .join("brain")
            .join(session)
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let short = logs.join("transcript.jsonl");
        let full = logs.join("transcript_full.jsonl");
        std::fs::write(&short, "").unwrap();
        std::fs::write(&full, "").unwrap();
        let prompt = format!("Review this long prompt\n{}", "detail\n".repeat(600));
        let receipt = AGY
            .prompt_acceptance_receipt(
                node.id,
                &prompt,
                crate::agent::provider::PromptAcceptanceContext::EstablishedTurn,
            )
            .unwrap()
            .expect("established AGY receipt requires the stored session");
        let record = |content: String, truncated_fields: serde_json::Value| {
            serde_json::json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-11T20:25:51Z",
                "content": content,
                "truncated_fields": truncated_fields
            })
        };
        let truncated = record(
            format!(
                "<USER_REQUEST>\n{}\n[... truncated ...]\n</USER_REQUEST>",
                prompt.chars().take(1_000).collect::<String>()
            ),
            serde_json::json!(["content"]),
        );
        let complete = record(
            format!("<USER_REQUEST>\n{prompt}\n</USER_REQUEST>"),
            serde_json::json!([]),
        );
        std::fs::write(
            &short,
            format!("{}\n", serde_json::to_string(&truncated).unwrap()),
        )
        .unwrap();
        std::fs::write(
            &full,
            format!("{}\n", serde_json::to_string(&complete).unwrap()),
        )
        .unwrap();

        assert!(
            receipt.accepted(),
            "the untruncated transcript is the acceptance evidence when the token-efficient transcript truncates a long prompt"
        );
    });
}

#[test]
fn native_receipt_preparation_is_owned_by_the_adapter_and_can_prevent_staging() {
    let _db = crate::db::test_support::isolated();
    let (id, _) = crate::db::test_support::installed_node_id_range().unwrap();
    assert!(CODEX
        .prompt_acceptance_receipt(
            id,
            "follow up",
            crate::agent::provider::PromptAcceptanceContext::EstablishedTurn,
        )
        .unwrap()
        .is_none());
    assert!(
        MUSE.prompt_acceptance_receipt(
            id,
            "follow up",
            crate::agent::provider::PromptAcceptanceContext::EstablishedTurn,
        )
        .is_err(),
        "Muse must identify its native session before staging"
    );
    let (registry, writes) = crate::agent::process::testing::capturing_registry(id);
    let prompt = PreparedPrompt::for_adapter(id, &MUSE, "follow up");
    let result = deliver(
        &registry,
        &MUSE,
        DeliveryRequest {
            prompt: &prompt,
            mode: DeliveryMode::LaterTurn,
            observation: ObservationRequirement::Required,
            expected_input: None,
            still_current: &|| Ok(true),
        },
    );
    registry.kill_session(id);
    assert_eq!(result.progress, DeliveryProgress::NotStaged);
    assert!(matches!(result.stop, Some(DeliveryStop::Unverified(_))));
    assert!(writes.try_recv().is_err());
}

#[test]
fn output_observation_retains_a_bounded_utf8_tail_and_fresh_cursor() {
    let output = OutputObservation::default();
    let now = Instant::now();
    output.record(&"é".repeat(10_000), now);
    let snapshot = output.snapshot(0, now);
    assert_eq!(snapshot.text, "é".repeat(8_000));
    assert_eq!(snapshot.activity.cursor, 20_000);
    output.record("\x1b[31mready\x1b[0m", now + Duration::from_secs(1));
    let fresh = output.snapshot(snapshot.activity.cursor, now + Duration::from_secs(2));
    assert_eq!(fresh.text, "ready");
    assert_eq!(fresh.activity.quiet, Some(Duration::from_secs(1)));
    let activity = output.activity(now + Duration::from_secs(2));
    assert_eq!(activity.cursor, 20_014);
    assert_eq!(activity.quiet, Some(Duration::from_secs(1)));
}

#[test]
fn output_observation_hysteresis_keeps_logical_tail_bounded() {
    let output = OutputObservation::default();
    let now = Instant::now();
    output.record(&"a".repeat(15_000), now);
    output.record(&"b".repeat(10_000), now);
    assert_eq!(
        output.snapshot(0, now).text,
        format!("{}{}", "a".repeat(6_000), "b".repeat(10_000))
    );
    output.record(&"c".repeat(8_000), now);
    assert_eq!(
        output.snapshot(0, now).text,
        format!("{}{}", "b".repeat(8_000), "c".repeat(8_000))
    );
}

#[test]
fn cancellation_during_prefill_readiness_and_submission_prevents_later_enter() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "Please review this complete task");
    for (cancel_at, expected_writes) in [(500, 0), (2_500, 1)] {
        let io = ScriptedIo::new(vec![
            (250, Event::Output(prompt.text().into())),
            (cancel_at, Event::Cancel),
        ]);
        let result = io.run(
            &CODEX,
            &prompt,
            DeliveryMode::Prefilled,
            ObservationRequirement::Required,
        );
        assert_eq!(result.stop, Some(DeliveryStop::Superseded));
        assert_eq!(io.writes.borrow().len(), expected_writes);
    }
}

#[test]
fn redraw_acknowledgement_does_not_claim_native_acceptance() {
    let prompt = PreparedPrompt::for_adapter(1, &ANTHROPIC, "work");
    let io = ScriptedIo::new(vec![(3_250, Event::Output("dialog redraw".into()))]);
    let result = io.run(
        &ANTHROPIC,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(
        result.progress,
        DeliveryProgress::EnterAcknowledged { attempts: 1 }
    );
    assert_eq!(result.stop, None);
}

#[test]
fn a_quiet_terminal_after_enter_gets_one_defensive_enter() {
    // Enter only added a newline: the redraw acknowledges it, then silence.
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "work");
    for observation in [
        ObservationRequirement::Unobserved,
        ObservationRequirement::Required,
    ] {
        let io = ScriptedIo::new(vec![]);
        io.acknowledge.set(true);
        let result = io.run(&CODEX, &prompt, DeliveryMode::LaterTurn, observation);
        assert_eq!(result.stop, None);
        assert_eq!(
            *io.writes.borrow(),
            vec![b"work".to_vec(), b"\r".to_vec(), b"\r".to_vec()],
            "{observation:?}"
        );
    }
}

#[test]
fn a_busy_terminal_or_native_receipt_gets_no_defensive_enter() {
    let prompt = PreparedPrompt::for_adapter(1, &CODEX, "work");
    // A running turn keeps redrawing through the confirmation window.
    let io = ScriptedIo::new(
        (1..=40)
            .map(|i| (i * 250, Event::Output("spinner".into())))
            .collect(),
    );
    io.acknowledge.set(true);
    io.run(
        &CODEX,
        &prompt,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Unobserved,
    );
    assert_eq!(*io.writes.borrow(), vec![b"work".to_vec(), b"\r".to_vec()]);

    let muse = PreparedPrompt::for_adapter(1, &MUSE, "review");
    let io = ScriptedIo::new(vec![]);
    io.receipt.set(Some(true));
    io.run(
        &MUSE,
        &muse,
        DeliveryMode::LaterTurn,
        ObservationRequirement::Required,
    );
    assert_eq!(
        *io.writes.borrow(),
        vec![b"review".to_vec(), b"\r".to_vec()]
    );
}
