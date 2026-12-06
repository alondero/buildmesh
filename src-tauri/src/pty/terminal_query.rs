pub(super) enum SequenceScan {
    Complete { len: usize, query: bool },
    Incomplete,
    NotSequence,
}

pub(super) fn scan_sequence(input: &[u8]) -> SequenceScan {
    if input.is_empty() {
        return SequenceScan::NotSequence;
    }
    match input[0] {
        0x1b => scan_escape(input),
        0x90 => scan_dcs(input, 1),
        0x9b => scan_csi(input, 1),
        0x9d => scan_osc(input, 1),
        _ => SequenceScan::NotSequence,
    }
}

fn scan_escape(input: &[u8]) -> SequenceScan {
    if input.len() < 2 {
        return SequenceScan::Incomplete;
    }
    match input[1] {
        b'P' => scan_dcs(input, 2),
        b'[' => scan_csi(input, 2),
        b']' => scan_osc(input, 2),
        _ => {
            let mut pos = 1;
            while pos < input.len() && matches!(input[pos], 0x20..=0x2f) {
                pos += 1;
            }
            if pos == input.len() {
                return SequenceScan::Incomplete;
            }
            if matches!(input[pos], 0x30..=0x7e) {
                SequenceScan::Complete {
                    len: pos + 1,
                    query: false,
                }
            } else {
                SequenceScan::NotSequence
            }
        }
    }
}

fn scan_csi(input: &[u8], start: usize) -> SequenceScan {
    let params_start = start;
    let mut pos = start;
    while pos < input.len() && matches!(input[pos], 0x30..=0x3f) {
        pos += 1;
    }
    let params_end = pos;
    while pos < input.len() && matches!(input[pos], 0x20..=0x2f) {
        pos += 1;
    }
    if pos == input.len() {
        return SequenceScan::Incomplete;
    }
    let final_byte = input[pos];
    if !matches!(final_byte, 0x40..=0x7e) {
        return SequenceScan::NotSequence;
    }
    let params = &input[params_start..params_end];
    let intermediates = &input[params_end..pos];
    SequenceScan::Complete {
        len: pos + 1,
        query: csi_is_query(params, intermediates, final_byte),
    }
}

fn first_number(params: &[u8]) -> Option<u32> {
    let digits = params
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 {
        return None;
    }
    std::str::from_utf8(&params[..digits]).ok()?.parse().ok()
}

fn csi_is_query(params: &[u8], intermediates: &[u8], final_byte: u8) -> bool {
    match final_byte {
        b'c' => {
            let prefixed = matches!(params.first(), Some(&b'>') | Some(&b'='))
                && (params.len() == 1 || first_number(&params[1..]).is_some());
            intermediates.is_empty()
                && (params.is_empty() || first_number(params).is_some() || prefixed)
        }
        b'n' => intermediates.is_empty() && matches!(params, b"5" | b"6" | b"?6"),
        b'p' => intermediates == b"$",
        b't' => intermediates.is_empty() && matches!(first_number(params), Some(14 | 16 | 18)),
        _ => false,
    }
}

fn scan_osc(input: &[u8], start: usize) -> SequenceScan {
    let mut pos = start;
    while pos < input.len() {
        match input[pos] {
            0x07 | 0x9c => {
                return SequenceScan::Complete {
                    len: pos + 1,
                    query: osc_is_query(&input[start..pos]),
                };
            }
            0x1b if pos + 1 < input.len() && input[pos + 1] == b'\\' => {
                return SequenceScan::Complete {
                    len: pos + 2,
                    query: osc_is_query(&input[start..pos]),
                };
            }
            0x1b if pos + 1 == input.len() => return SequenceScan::Incomplete,
            _ => pos += 1,
        }
    }
    SequenceScan::Incomplete
}

fn osc_is_query(body: &[u8]) -> bool {
    let mut parts = body.split(|byte| *byte == b';');
    let code = parts.next().unwrap_or_default();
    let rest: Vec<&[u8]> = parts.collect();
    if matches!(code, b"10" | b"11" | b"12") {
        return rest.iter().any(|part| *part == b"?");
    }
    if code == b"4" {
        return rest.iter().skip(1).step_by(2).any(|part| *part == b"?");
    }
    false
}

fn scan_dcs(input: &[u8], start: usize) -> SequenceScan {
    let mut pos = start;
    while pos < input.len() && matches!(input[pos], 0x30..=0x3f) {
        pos += 1;
    }
    let intermediates_start = pos;
    while pos < input.len() && matches!(input[pos], 0x20..=0x2f) {
        pos += 1;
    }
    if pos == input.len() {
        return SequenceScan::Incomplete;
    }
    let final_byte = input[pos];
    if !matches!(final_byte, 0x40..=0x7e) {
        return SequenceScan::NotSequence;
    }
    let query = &input[intermediates_start..pos] == b"$" && final_byte == b'q';
    pos += 1;
    while pos < input.len() {
        match input[pos] {
            0x9c => {
                return SequenceScan::Complete {
                    len: pos + 1,
                    query,
                };
            }
            0x1b if pos + 1 < input.len() && input[pos + 1] == b'\\' => {
                return SequenceScan::Complete {
                    len: pos + 2,
                    query,
                };
            }
            0x1b if pos + 1 == input.len() => return SequenceScan::Incomplete,
            _ => pos += 1,
        }
    }
    SequenceScan::Incomplete
}

pub(super) fn filter_terminal_queries(input: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let mut filtered = Vec::with_capacity(input.len());
    let mut pos = 0;
    while pos < input.len() {
        match scan_sequence(&input[pos..]) {
            SequenceScan::Complete { len, query } => {
                if !query {
                    filtered.extend_from_slice(&input[pos..pos + len]);
                }
                pos += len;
            }
            SequenceScan::Incomplete => return (filtered, input[pos..].to_vec()),
            SequenceScan::NotSequence => {
                filtered.push(input[pos]);
                pos += 1;
            }
        }
    }
    (filtered, Vec::new())
}

#[cfg(test)]
#[path = "terminal_query_tests.rs"]
mod tests;
