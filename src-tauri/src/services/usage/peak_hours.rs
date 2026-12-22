use serde::{Deserialize, Serialize};

const HOUR: i32 = 60;
const DAY: i32 = 24 * HOUR;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "PeakSpan.ts")]
pub struct PeakSpan {
    pub start_minute: i32,
    pub end_minute: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ts_rs::TS)]
#[ts(export, export_to = "PeakSchedule.ts")]
pub struct PeakSchedule {
    pub label: String,
    pub note: String,
    pub peak: Vec<PeakSpan>,
}

fn spans(days: i32, hours: &[(i32, i32)]) -> Vec<PeakSpan> {
    (0..days)
        .flat_map(|day| {
            hours.iter().map(move |(start, end)| PeakSpan {
                start_minute: day * DAY + start * HOUR,
                end_minute: day * DAY + end * HOUR,
            })
        })
        .collect()
}

pub(crate) fn deepseek(label: &str) -> PeakSchedule {
    PeakSchedule {
        label: label.to_string(),
        note: "Off-peak is half the peak rate. Chinese public holidays are off-peak all day."
            .to_string(),
        peak: spans(5, &[(1, 4), (6, 10)]),
    }
}

pub(crate) fn minimax_models() -> PeakSchedule {
    PeakSchedule {
        label: "MiniMax Code models".to_string(),
        note: "Off-peak uses half the quota, in MiniMax Code only.".to_string(),
        peak: spans(7, &[(1, 15)]),
    }
}

#[cfg(test)]
#[path = "peak_hours_tests.rs"]
mod tests;
