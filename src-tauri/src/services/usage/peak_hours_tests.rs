use super::super::catalog;
use super::*;
use chrono::{DateTime, Datelike, Timelike};

fn is_peak(schedule: &PeakSchedule, at: &str) -> bool {
    let utc = DateTime::parse_from_rfc3339(at).unwrap().to_utc();
    let minute = utc.weekday().num_days_from_monday() as i32 * DAY
        + utc.hour() as i32 * HOUR
        + utc.minute() as i32;
    schedule
        .peak
        .iter()
        .any(|span| (span.start_minute..span.end_minute).contains(&minute))
}

#[test]
fn minimax_models_are_off_peak_from_7am_to_5pm_pst_every_day() {
    let schedule = &catalog::peak_hours("minimax")[0];
    for day in ["2026-12-21", "2026-12-26"] {
        assert!(is_peak(schedule, &format!("{day}T06:59:00-08:00")));
        assert!(!is_peak(schedule, &format!("{day}T07:00:00-08:00")));
        assert!(!is_peak(schedule, &format!("{day}T16:59:00-08:00")));
        assert!(is_peak(schedule, &format!("{day}T17:00:00-08:00")));
    }
}

#[test]
fn deepseek_peaks_on_sunday_to_thursday_evenings_pst() {
    for schedule in [
        &catalog::peak_hours("minimax")[1],
        &catalog::peak_hours("deepseek")[0],
    ] {
        for day in ["2026-12-20", "2026-12-24"] {
            assert!(!is_peak(schedule, &format!("{day}T16:59:00-08:00")));
            assert!(is_peak(schedule, &format!("{day}T17:00:00-08:00")));
            assert!(!is_peak(schedule, &format!("{day}T20:00:00-08:00")));
            assert!(is_peak(schedule, &format!("{day}T22:00:00-08:00")));
        }
        assert!(is_peak(schedule, "2026-12-25T01:59:00-08:00"));
        assert!(!is_peak(schedule, "2026-12-25T02:00:00-08:00"));
        assert!(!is_peak(schedule, "2026-12-25T17:00:00-08:00"));
        assert!(!is_peak(schedule, "2026-12-26T22:00:00-08:00"));
    }
}

#[test]
fn a_provider_with_one_rate_has_no_peak_hours() {
    assert!(catalog::peak_hours("anthropic").is_empty());
    assert!(catalog::peak_hours("not-a-provider").is_empty());
}
