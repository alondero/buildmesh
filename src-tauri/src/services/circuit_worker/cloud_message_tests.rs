use super::*;
use crate::circuit::{context::CircuitContext, model::CircuitGraph, stepper::RunState};
use crate::services::claude_cloud::message::Delivery;

fn view() -> RunView {
    let mut context = CircuitContext::new();
    context.set("cloud.session_id", "session_x");
    context.set("cloud.round", "2");
    RunView {
        run_id: 1,
        graph: CircuitGraph::cloud_session_pr_review(3),
        state: RunState::Running,
        context,
        steps: vec![],
    }
}

fn send(delivery: Delivery) -> CircuitEvent {
    message_cloud_session(
        &view(),
        "send_feedback",
        Some("Round {{cloud.round}}"),
        |session, message| {
            assert_eq!((session, message), ("session_x", "Round 2"));
            delivery
        },
    )
}

#[test]
fn a_refusal_is_routed_with_its_reason() {
    assert!(matches!(
        send(Delivery::Sent),
        CircuitEvent::GithubActionResult {
            success: true,
            error: None,
            ..
        }
    ));
    assert!(matches!(
        send(Delivery::Refused("not signed in".into())),
        CircuitEvent::GithubActionResult { success: false, error: Some(reason), .. }
            if reason == "not signed in"
    ));
}

#[test]
fn an_unknown_delivery_waits_for_a_person() {
    assert!(matches!(
        send(Delivery::Unknown("timed out".into())),
        CircuitEvent::EffectUncertain { reason, .. } if reason.contains("timed out")
    ));
}

#[test]
fn only_devin_runs_answer_on_github() {
    let mut view = view();
    assert!(!answers_on_github(&view), "an older run is Claude's");
    view.context.set("cloud.provider", "claude");
    assert!(!answers_on_github(&view));
    view.context.set("cloud.provider", "devin");
    assert!(answers_on_github(&view));
}
