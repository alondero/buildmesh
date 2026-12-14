//! Real Windows PTY contract: frame-complete must follow the final cursor move.
use portable_pty::{Child, CommandBuilder, MasterPty};
use std::io::Read;
use std::sync::mpsc;
use std::time::{Duration, Instant};

// The inbox ConPTY forwards unknown DEC 2026 markers immediately, but renders
// recognized cursor/text sequences later. This is the same ordering as Codex's
// animated composer; no model, account, or installed Codex is required.
const FRAME: &str = "\x1b[?2026h\x1b[?25l\x1b[3;20H*\x1b[0 q\x1b[6;9H\x1b[?25h\x1b[?2026l";

fn script() -> String {
    format!(
        "$frame = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{}')); for ($i=0; $i -lt 12; $i++) {{ [Console]::Write($frame); Start-Sleep -Milliseconds 30 }}; [Console]::Write('FRAME_PROBE_DONE'); Start-Sleep -Seconds 10",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, FRAME)
    )
}

fn assert_frames(mut child: Box<dyn Child + Send + Sync>, master: Box<dyn MasterPty + Send>) {
    let mut reader = master.try_clone_reader().unwrap();
    let (tx, rx) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        let mut buf = [0; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    // Two-phase deadline, not one wall clock for everything (issue #2049).
    // Phase one waits for a cold `powershell.exe` (plus AppContainer setup
    // in the `spawn_in_appcontainer` variant) to start emitting: 10s was
    // under that on a loaded 24-core host and reported a false "PTY did
    // not deliver probe output". Probe content — the first synchronized
    // frame, or the done marker itself — ends that phase: the 12 frames
    // take ~360ms to emit, so from there a much tighter emission bound
    // applies, and a delivery regression fails in seconds instead of
    // stalling the suite for the whole start-up allowance. Earlier bytes
    // (shell banner, echo) prove nothing about frame delivery, so they
    // must not start the tight bound.
    // A child that exits before delivering the marker is a broken fixture
    // (or a dead child), never a slow start — but bytes the reader thread
    // forwarded around the exit still count, so the loop drains them
    // before judging. The child sleeps 10s after the marker on purpose,
    // which is why a healthy run stops on the probe marker rather than
    // on EOF.
    const SPAWN_BUDGET: Duration = Duration::from_secs(60);
    const EMIT_BUDGET: Duration = Duration::from_secs(10);
    // Grace to let bytes already in flight land after the child exits.
    const EXIT_DRAIN_GRACE: Duration = Duration::from_secs(2);
    const MARKER: &[u8] = b"FRAME_PROBE_DONE";
    const FRAME_START: &[u8] = b"\x1b[?2026h";
    let contains =
        |output: &[u8], needle: &[u8]| output.windows(needle.len()).any(|window| window == needle);
    let mut deadline = Instant::now() + SPAWN_BUDGET;
    let mut output = Vec::new();
    let mut child_exited_early = false;
    let mut emitting = false;
    while Instant::now() < deadline {
        if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
            output.extend(bytes);
            if !emitting && (contains(&output, FRAME_START) || contains(&output, MARKER)) {
                emitting = true;
                deadline = Instant::now() + EMIT_BUDGET;
            }
            if contains(&output, MARKER) {
                break;
            }
        }
        if child
            .try_wait()
            .map(|status| status.is_some())
            .unwrap_or(true)
        {
            let grace = Instant::now() + EXIT_DRAIN_GRACE;
            while !contains(&output, MARKER) && Instant::now() < grace {
                if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                    output.extend(bytes);
                }
            }
            child_exited_early = !contains(&output, MARKER);
            break;
        }
    }
    let _ = child.kill();
    drop(master);
    thread.join().unwrap();
    let output = String::from_utf8(output).unwrap();
    assert!(
        !child_exited_early,
        "probe child exited before delivering FRAME_PROBE_DONE: {output:?}"
    );
    assert!(
        output.contains("FRAME_PROBE_DONE"),
        "PTY did not deliver probe output: {output:?}"
    );
    let frames: Vec<_> = output.split("\x1b[?2026h").skip(1).collect();
    assert_eq!(frames.len(), 12, "missing synchronized frames: {output:?}");
    for frame in frames {
        let end = frame.find("\x1b[?2026l").expect("frame end");
        assert!(
            frame[..end].contains("\x1b[6;9H"),
            "cursor restoration escaped the synchronized frame: {frame:?}"
        );
        assert!(
            frame[..end].contains('*'),
            "animation escaped the synchronized frame: {frame:?}"
        );
    }
}

#[test]
fn native_conpty_preserves_synchronized_cursor_frames() {
    let pair = crate::agent::spawn::open_pty_pair(24, 80).unwrap();
    let mut command = CommandBuilder::new("powershell.exe");
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        &script(),
    ]);
    let child = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    assert_frames(child, pair.master);
}

#[test]
fn owned_conpty_preserves_synchronized_cursor_frames() {
    let command = format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
        crate::env::encode_powershell(&script())
    );
    let (child, master) =
        crate::sandbox::conpty::spawn_in_appcontainer(&command, None, &[], 24, 80, None).unwrap();
    assert_frames(Box::new(child), Box::new(master));
}

#[test]
#[ignore = "#2199 needs an installed interactive agent CLI"]
fn paste_line_endings_survive_a_bracketed_paste_on_conpty() {
    let harness =
        std::env::var("CODEX_PASTE_PROBE_HARNESS").unwrap_or_else(|_| "codex".to_string());
    let lines: Vec<String> = (1..=12)
        .map(|index| format!("pasteline{index}end{index}"))
        .collect();
    let body = lines.join("\n");

    let mut report = Vec::new();
    let mut cr_preserved = None;
    let mut cr_tokens_in_transcript = 0;
    for (label, newline) in [("lf", "\n"), ("crlf", "\r\n"), ("cr", "\r")] {
        let transcript_bytes =
            probe_paste_into_composer(&harness, label, &body.replace('\n', newline));
        let transcript = String::from_utf8_lossy(&transcript_bytes).into_owned();
        let screen = probe_screen(&transcript);
        let rows = screen.rendered_rows();
        let mut preserved = 0;
        let mut shared = 0;
        let mut glued = 0;
        let mut absent = 0;
        for line in &lines {
            match probe_line_status(&rows, &lines, line) {
                ProbeLineStatus::Preserved => preserved += 1,
                ProbeLineStatus::SharedOrEmbedded => shared += 1,
                ProbeLineStatus::GluedSubstring => glued += 1,
                ProbeLineStatus::Absent => absent += 1,
            }
        }
        if label == "cr" {
            cr_preserved = Some(preserved);
            cr_tokens_in_transcript = lines
                .iter()
                .filter(|line| transcript.contains(line.as_str()))
                .count();
        }
        report.push(format!(
            "{label}: {preserved}/{} preserved as their own row \
             (shared/embedded: {shared}, glued: {glued}, absent: {absent})",
            lines.len()
        ));
        eprintln!(
            "\n=== {harness} / {label} ({preserved}/{} separated) ===\n{}",
            lines.len(),
            rows.iter()
                .filter(|row| !row.is_empty())
                .map(|row| format!("| {row}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        eprintln!(
            "probe ({harness} / {label}): unmodelled sequences in transcript: {}",
            if screen.unmodelled_sequences.is_empty() {
                "(none)".to_string()
            } else {
                screen
                    .unmodelled_sequences
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(", ")
            }
        );
    }

    eprintln!("\nProbe summary for {harness}:\n{}", report.join("\n"));
    assert!(
        cr_tokens_in_transcript > 0,
        "{harness} never rendered any probe line for the CR paste, so this run \
         measured startup rather than a composer (is the harness installed and \
         authenticated?). The screens printed above show what it rendered \
         instead.\n{}",
        report.join("\n")
    );
    assert_eq!(
        cr_preserved,
        Some(lines.len()),
        "CR must preserve every line as its own rendered row for {harness}. If this \
         harness now handles CR like LF, drop its `paste_requires_cr_newlines` opt-in \
         and update docs/learning/grok-terminal-paste.md instead.\n{}",
        report.join("\n")
    );
}

const PROBE_ROWS: u16 = 35;
const PROBE_COLS: u16 = 140;

#[derive(Debug)]
struct Screen {
    rows: usize,
    cols: usize,
    cells: Vec<Vec<char>>,
    row: usize,
    col: usize,
    pending_wrap: bool,
    scroll_top: usize,
    scroll_bottom: usize,
    saved_cursor: (usize, usize, bool),
    parked_cells: Vec<Vec<char>>,
    in_alt_screen: bool,
    alt_via_1049: bool,
    unmodelled_sequences: std::collections::BTreeSet<String>,
}

impl Screen {
    fn new(rows: usize, cols: usize) -> Self {
        Self {
            rows,
            cols,
            cells: vec![vec![' '; cols]; rows],
            row: 0,
            col: 0,
            pending_wrap: false,
            scroll_top: 0,
            scroll_bottom: rows.saturating_sub(1),
            saved_cursor: (0, 0, false),
            parked_cells: vec![vec![' '; cols]; rows],
            in_alt_screen: false,
            alt_via_1049: false,
            unmodelled_sequences: std::collections::BTreeSet::new(),
        }
    }

    fn last_column(&self) -> usize {
        self.cols - 1
    }

    fn effective_column(&self) -> usize {
        self.col.min(self.last_column())
    }

    fn cursor_position_report(&self) -> (usize, usize) {
        (self.row + 1, self.effective_column() + 1)
    }

    fn feed(&mut self, text: &str) {
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '\x1b' => self.escape(&mut chars),
                '\r' => {
                    self.col = 0;
                    self.pending_wrap = false;
                }
                '\n' => self.index(),
                '\u{8}' => {
                    self.col = self.effective_column().saturating_sub(1);
                    self.pending_wrap = false;
                }
                c if (c as u32) < 0x20 => {}
                c => self.put(c),
            }
        }
    }

    fn escape(&mut self, chars: &mut std::iter::Peekable<std::str::Chars>) {
        match chars.peek() {
            Some('M') => {
                chars.next();
                self.reverse_index();
            }
            Some('7') => {
                chars.next();
                self.save_cursor();
            }
            Some('8') => {
                chars.next();
                self.restore_cursor();
            }
            Some('D') => {
                chars.next();
                self.index();
            }
            Some('E') => {
                chars.next();
                self.col = 0;
                self.index();
            }
            Some('[') => {
                chars.next();
                self.csi(chars);
            }
            Some(']') => {
                chars.next();
                let mut previous = '\0';
                for c in chars.by_ref() {
                    if previous == '\x1b' || c == '\x07' {
                        break;
                    }
                    previous = c;
                }
            }
            Some('(') | Some(')') | Some('#') => {
                chars.next();
                chars.next();
            }
            Some(other) => {
                self.unmodelled_sequences.insert(format!("ESC {other}"));
                chars.next();
            }
            None => {}
        }
    }

    fn csi(&mut self, chars: &mut std::iter::Peekable<std::str::Chars>) {
        let mut parameters = String::new();
        let final_byte = loop {
            match chars.peek() {
                Some(&c) if ('\x40'..='\x7e').contains(&c) => {
                    chars.next();
                    break c;
                }
                Some(&c) => {
                    chars.next();
                    parameters.push(c);
                }
                None => return,
            }
        };
        if let Some(private) = parameters.strip_prefix('?') {
            match final_byte {
                'h' => self.enter_alt_screen(private),
                'l' => self.exit_alt_screen(private),
                _ => {}
            }
            return;
        }
        let numbers: Vec<usize> = parameters
            .split(';')
            .map(|part| part.parse::<usize>().unwrap_or(0))
            .collect();
        let first = numbers.first().copied().filter(|n| *n != 0).unwrap_or(1);
        match final_byte {
            'H' | 'f' => {
                self.row = (numbers.first().copied().unwrap_or(1).max(1) - 1)
                    .min(self.rows.saturating_sub(1));
                self.col =
                    (numbers.get(1).copied().unwrap_or(1).max(1) - 1).min(self.last_column());
                self.pending_wrap = false;
            }
            'A' => {
                self.row = self.row.saturating_sub(first);
                self.pending_wrap = false;
            }
            'B' => {
                self.row = (self.row + first).min(self.rows.saturating_sub(1));
                self.pending_wrap = false;
            }
            'C' => {
                self.col = (self.effective_column() + first).min(self.last_column());
                self.pending_wrap = false;
            }
            'D' => {
                self.col = self.effective_column().saturating_sub(first);
                self.pending_wrap = false;
            }
            'E' => {
                self.row = (self.row + first).min(self.rows.saturating_sub(1));
                self.col = 0;
                self.pending_wrap = false;
            }
            'F' => {
                self.row = self.row.saturating_sub(first);
                self.col = 0;
                self.pending_wrap = false;
            }
            'G' => {
                self.col = (first - 1).min(self.last_column());
                self.pending_wrap = false;
            }
            'd' => {
                self.row = (first - 1).min(self.rows.saturating_sub(1));
                self.pending_wrap = false;
            }
            'r' => {
                let top = numbers.first().copied().unwrap_or(1).max(1) - 1;
                let bottom = numbers
                    .get(1)
                    .copied()
                    .unwrap_or(self.rows)
                    .clamp(1, self.rows)
                    - 1;
                if top < bottom {
                    self.scroll_top = top;
                    self.scroll_bottom = bottom;
                } else {
                    self.scroll_top = 0;
                    self.scroll_bottom = self.rows.saturating_sub(1);
                }
                self.row = 0;
                self.col = 0;
                self.pending_wrap = false;
            }
            's' => self.save_cursor(),
            'u' => self.restore_cursor(),
            'm' | 'c' | 'n' | 'p' | 't' => {}
            'K' => {
                let column = self.effective_column();
                let last = self.last_column();
                let range = match numbers.first().copied().unwrap_or(0) {
                    1 => 0..=column,
                    2 => 0..=last,
                    _ => column..=last,
                };
                for cell in self.cells[self.row][range].iter_mut() {
                    *cell = ' ';
                }
            }
            'J' => {
                let column = self.effective_column();
                match numbers.first().copied().unwrap_or(0) {
                    1 => {
                        for row in 0..self.row {
                            self.cells[row].fill(' ');
                        }
                        for cell in self.cells[self.row][..=column].iter_mut() {
                            *cell = ' ';
                        }
                    }
                    2 => self.cells.iter_mut().for_each(|row| row.fill(' ')),
                    _ => {
                        for cell in self.cells[self.row][column..].iter_mut() {
                            *cell = ' ';
                        }
                        for row in self.row + 1..self.rows {
                            self.cells[row].fill(' ');
                        }
                    }
                }
            }
            other => {
                self.unmodelled_sequences.insert(format!("CSI {other}"));
            }
        }
    }

    fn enter_alt_screen(&mut self, private_params: &str) {
        let modes: Vec<&str> = private_params.split(';').collect();
        if !modes
            .iter()
            .any(|mode| matches!(*mode, "47" | "1047" | "1049"))
        {
            return;
        }
        self.alt_via_1049 = modes.contains(&"1049");
        if self.alt_via_1049 {
            self.save_cursor();
        }
        if !self.in_alt_screen {
            std::mem::swap(&mut self.cells, &mut self.parked_cells);
            self.in_alt_screen = true;
        }
        if self.alt_via_1049 {
            self.cells.iter_mut().for_each(|row| row.fill(' '));
            self.row = 0;
            self.col = 0;
            self.pending_wrap = false;
        }
    }

    fn exit_alt_screen(&mut self, private_params: &str) {
        let modes: Vec<&str> = private_params.split(';').collect();
        if !self.in_alt_screen
            || !modes
                .iter()
                .any(|mode| matches!(*mode, "47" | "1047" | "1049"))
        {
            return;
        }
        std::mem::swap(&mut self.cells, &mut self.parked_cells);
        self.in_alt_screen = false;
        if self.alt_via_1049 {
            self.restore_cursor();
            self.alt_via_1049 = false;
        }
    }

    fn save_cursor(&mut self) {
        self.saved_cursor = (self.row, self.col, self.pending_wrap);
    }

    fn restore_cursor(&mut self) {
        (self.row, self.col, self.pending_wrap) = self.saved_cursor;
    }

    fn put(&mut self, ch: char) {
        if self.pending_wrap {
            self.col = 0;
            self.index();
            self.pending_wrap = false;
        }
        self.cells[self.row][self.col] = ch;
        if self.col == self.last_column() {
            self.col += 1;
            self.pending_wrap = true;
        } else {
            self.col += 1;
        }
    }

    fn index(&mut self) {
        self.pending_wrap = false;
        if self.row == self.scroll_bottom {
            self.scroll_region_up();
            return;
        }
        if self.row + 1 < self.rows {
            self.row += 1;
        }
    }

    fn reverse_index(&mut self) {
        self.pending_wrap = false;
        if self.row == self.scroll_top {
            self.scroll_region_down();
            return;
        }
        self.row = self.row.saturating_sub(1);
    }

    fn scroll_region_up(&mut self) {
        if self.scroll_top < self.scroll_bottom {
            self.cells.remove(self.scroll_top);
            self.cells.insert(self.scroll_bottom, vec![' '; self.cols]);
        }
    }

    fn scroll_region_down(&mut self) {
        if self.scroll_top < self.scroll_bottom {
            self.cells.remove(self.scroll_bottom);
            self.cells.insert(self.scroll_top, vec![' '; self.cols]);
        }
    }

    fn rendered_rows(&self) -> Vec<String> {
        self.cells
            .iter()
            .map(|row| row.iter().collect::<String>().trim_end().to_string())
            .collect()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ProbeLineStatus {
    Preserved,
    SharedOrEmbedded,
    GluedSubstring,
    Absent,
}

fn probe_line_status(rows: &[String], lines: &[String], line: &str) -> ProbeLineStatus {
    let mut saw_word = false;
    let mut saw_substring = false;
    for rendered in rows {
        let words: Vec<&str> = rendered.split_whitespace().collect();
        if words.contains(&line) {
            saw_word = true;
            let other_probe_word = words
                .iter()
                .any(|word| *word != line && lines.iter().any(|l| l == word));
            let other_word_chars = words
                .iter()
                .any(|word| *word != line && word.chars().any(|c| c.is_alphanumeric()));
            if !other_probe_word && !other_word_chars {
                return ProbeLineStatus::Preserved;
            }
        } else if rendered.contains(line) {
            saw_substring = true;
        }
    }
    if saw_word {
        ProbeLineStatus::SharedOrEmbedded
    } else if saw_substring {
        ProbeLineStatus::GluedSubstring
    } else {
        ProbeLineStatus::Absent
    }
}

fn preserved_line_count(rows: &[String], lines: &[String]) -> usize {
    lines
        .iter()
        .filter(|line| probe_line_status(rows, lines, line) == ProbeLineStatus::Preserved)
        .count()
}

#[test]
fn glued_lines_are_not_counted_as_preserved() {
    let lines: Vec<String> = (1..=4)
        .map(|index| format!("pasteline{index}end{index}"))
        .collect();

    let mut screen = Screen::new(20, 60);
    screen.feed("│ pasteline1end1\r\n│ pasteline2end2\r\n│ pasteline3end3\r\n│ pasteline4end4");
    assert_eq!(preserved_line_count(&screen.rendered_rows(), &lines), 4);

    let mut glued = Screen::new(20, 60);
    glued.feed("│ pasteline1end1pasteline2end2pasteline3end3pasteline4end4");
    assert_eq!(
        preserved_line_count(&glued.rendered_rows(), &lines),
        0,
        "glued rows must not count as preserved lines"
    );

    let mut partial = Screen::new(20, 60);
    partial.feed("pasteline1end1pasteline2end2\r\npasteline3end3\r\npasteline4end4");
    assert_eq!(preserved_line_count(&partial.rendered_rows(), &lines), 2);

    let mut single = Screen::new(20, 60);
    single.feed("pasteline1end1");
    assert_eq!(preserved_line_count(&single.rendered_rows(), &lines), 1);
}

#[test]
fn token_inside_unrelated_text_is_not_preserved() {
    let lines = vec!["pasteline1end1".to_string(), "pasteline2end2".to_string()];

    let mut embedded = Screen::new(10, 60);
    embedded.feed("error: pasteline1end1 could not be sent\r\npasteline2end2");
    let rows = embedded.rendered_rows();
    assert_eq!(
        probe_line_status(&rows, &lines, "pasteline1end1"),
        ProbeLineStatus::SharedOrEmbedded
    );
    assert_eq!(preserved_line_count(&rows, &lines), 1);

    let mut shared = Screen::new(10, 60);
    shared.feed("pasteline1end1 pasteline2end2");
    assert_eq!(preserved_line_count(&shared.rendered_rows(), &lines), 0);

    let mut framed = Screen::new(10, 60);
    framed.feed("│ › pasteline1end1 ↑");
    assert_eq!(
        probe_line_status(&framed.rendered_rows(), &lines, "pasteline1end1"),
        ProbeLineStatus::Preserved
    );
}

#[test]
fn alternate_screen_is_swapped_not_merged() {
    let mut screen = Screen::new(6, 30);
    screen.feed("before the tui");
    screen.feed("\x1b[?1049h\x1b[1;1Hinside alt");
    assert_eq!(screen.rendered_rows()[0], "inside alt");
    screen.feed("\x1b[?1049l");
    assert_eq!(
        screen.rendered_rows()[0],
        "before the tui",
        "leaving the alternate screen must restore the main screen"
    );
}

#[test]
fn unmodelled_sequences_are_recorded() {
    let mut screen = Screen::new(6, 30);
    screen.feed("\x1b[31mred\x1b[0m\x1b[6n\x1b[c");
    assert!(
        screen.unmodelled_sequences.is_empty(),
        "SGR and queries are ignored by design: {:?}",
        screen.unmodelled_sequences
    );
    screen.feed("\x1b[2L");
    assert!(
        screen.unmodelled_sequences.contains("CSI L"),
        "insert-lines must be recorded as unmodelled: {:?}",
        screen.unmodelled_sequences
    );
}

#[test]
fn probe_answers_terminal_queries() {
    let mut screen = Screen::new(35, 140);
    screen.feed("abc\r\nde");
    let responses = probe_query_responses(b"\x1b[6n\x1b[c\x1b[18t", 0, &screen);
    assert_eq!(
        String::from_utf8_lossy(&responses),
        "\x1b[2;3R\x1b[?62c\x1b[8;35;140t"
    );

    let first = probe_query_responses(b"\x1b[6", 0, &screen);
    assert!(first.is_empty());
    let window = b"\x1b[6n";
    let second = probe_query_responses(window, 3, &screen);
    assert_eq!(String::from_utf8_lossy(&second), "\x1b[2;3R");
    let third = probe_query_responses(window, window.len(), &screen);
    assert!(third.is_empty());
}

#[test]
fn repainted_rows_are_replaced_not_appended() {
    let mut screen = Screen::new(10, 40);

    screen.feed("\x1b[1;1H│ pasteline1end1\r\n│ pasteline2end2");
    assert_eq!(
        screen
            .rendered_rows()
            .iter()
            .filter(|row| !row.is_empty())
            .count(),
        2
    );

    screen.feed("\x1b[1;1H\x1b[2J│ pasteline1end1pasteline2end2");
    let rows = screen.rendered_rows();
    assert_eq!(rows[0], "│ pasteline1end1pasteline2end2");
    assert_eq!(
        rows.iter().filter(|row| !row.is_empty()).count(),
        1,
        "the erased second row survived the repaint: {rows:?}"
    );
    assert_eq!(
        preserved_line_count(&rows, &["pasteline2end2".to_string()]),
        0,
        "a row erased by a full-screen redraw must not count as preserved"
    );

    let mut addressed = Screen::new(6, 30);
    addressed.feed("\x1b[3;1Hbottom row\x1b[1;1Htop row");
    let rows = addressed.rendered_rows();
    assert_eq!(rows[0], "top row");
    assert_eq!(rows[2], "bottom row");

    let mut styled = Screen::new(4, 30);
    styled.feed("\x1b[?25l\x1b[38;5;6mstyled\x1b[0m\x1b[?25h");
    assert_eq!(styled.rendered_rows()[0], "styled");

    let mut titled = Screen::new(4, 30);
    titled.feed("\x1b]0;my title\x07visible");
    assert_eq!(titled.rendered_rows()[0], "visible");

    let mut scrolled = Screen::new(3, 20);
    scrolled.feed("first\r\nsecond\r\nthird\r\nfourth");
    let rows = scrolled.rendered_rows();
    assert_eq!(rows[0], "second", "{rows:?}");
    assert_eq!(rows[2], "fourth", "{rows:?}");
}

#[test]
fn erase_at_the_right_margin_does_not_panic() {
    let mut screen = Screen::new(4, 8);
    screen.feed("abcdefgh");
    screen.feed("\x1b[1K");
    assert_eq!(
        screen.rendered_rows()[0],
        "",
        "erase-to-start must clear the row"
    );

    let mut mid = Screen::new(4, 8);
    mid.feed("abcdefgh");
    mid.feed("\x1b[1;5H\x1b[1K");
    assert_eq!(mid.rendered_rows()[0], "     fgh");

    let mut display = Screen::new(4, 8);
    display.feed("abcdefgh\x1b[1J");
    assert_eq!(display.rendered_rows()[0], "");

    let mut wrapped = Screen::new(4, 8);
    wrapped.feed("abcdefghZ");
    assert_eq!(
        wrapped.rendered_rows()[1],
        "Z",
        "the deferred wrap must carry the next character to the next row: {:?}",
        wrapped.rendered_rows()
    );
}

#[test]
fn save_and_restore_at_the_right_margin_does_not_panic() {
    let mut decsc = Screen::new(4, 8);
    decsc.feed("abcdefgh\x1b7\x1b[1;1H\x1b8Z");
    assert_eq!(
        decsc.rendered_rows()[0],
        "abcdefgh",
        "{:?}",
        decsc.rendered_rows()
    );
    assert_eq!(decsc.rendered_rows()[1], "Z", "{:?}", decsc.rendered_rows());

    let mut csi = Screen::new(4, 8);
    csi.feed("abcdefgh\x1b[s\x1b[1;1H\x1b[uZ");
    assert_eq!(
        csi.rendered_rows()[0],
        "abcdefgh",
        "{:?}",
        csi.rendered_rows()
    );
    assert_eq!(csi.rendered_rows()[1], "Z", "{:?}", csi.rendered_rows());

    let mut alt = Screen::new(4, 8);
    alt.feed("abcdefgh\x1b[?1049h\x1b[?1049lZ");
    assert_eq!(
        alt.rendered_rows()[0],
        "abcdefgh",
        "{:?}",
        alt.rendered_rows()
    );
    assert_eq!(alt.rendered_rows()[1], "Z", "{:?}", alt.rendered_rows());
}

#[test]
fn scroll_region_and_reverse_index_are_applied() {
    let mut screen = Screen::new(6, 12);
    screen.feed("\x1b[1;1Ha\r\nb\r\nc\r\nd\r\ne\r\nf");
    screen.feed("\x1b[3;5H\x1b[3;4r");
    screen.feed("\x1b[4;1H\r\n\r\n");
    let rows = screen.rendered_rows();
    assert_eq!(rows[0], "a", "{rows:?}");
    assert_eq!(rows[1], "b", "{rows:?}");

    let mut reverse = Screen::new(5, 12);
    reverse.feed("\x1b[1;1Habove\r\ntop1\r\ntop2\r\nbot1\r\nbot2");
    reverse.feed("\x1b[2;4r\x1b[2;1H\x1bM");
    let rows = reverse.rendered_rows();
    assert_eq!(rows[0], "above", "a row above the region moved: {rows:?}");
    assert_eq!(
        rows[1], "",
        "reverse index must blank the region top: {rows:?}"
    );
    assert_eq!(rows[2], "top1", "region content must shift down: {rows:?}");
    assert_eq!(rows[3], "top2", "{rows:?}");
    assert_eq!(rows[4], "bot2", "a row below the region moved: {rows:?}");
}

fn probe_screen(transcript: &str) -> Screen {
    let mut screen = Screen::new(PROBE_ROWS.into(), PROBE_COLS.into());
    screen.feed(transcript);
    screen
}

fn probe_query_responses(window: &[u8], new_start: usize, screen: &Screen) -> Vec<u8> {
    let mut responses = Vec::new();
    let mut pos = 0;
    while pos + 1 < window.len() {
        if window[pos] != 0x1b || window[pos + 1] != b'[' {
            pos += 1;
            continue;
        }
        let mut end = pos + 2;
        while end < window.len() && matches!(window[end], 0x30..=0x3f) {
            end += 1;
        }
        let params_start = pos + 2;
        let params_end = end;
        while end < window.len() && matches!(window[end], 0x20..=0x2f) {
            end += 1;
        }
        if end >= window.len() || !matches!(window[end], 0x40..=0x7e) {
            break;
        }
        let params = &window[params_start..params_end];
        let intermediates = &window[params_end..end];
        let final_byte = window[end];
        end += 1;
        if end <= new_start {
            pos = end;
            continue;
        }
        let response: Option<String> = match (params, intermediates, final_byte) {
            (b"6" | b"?6", b"", b'n') => {
                let (row, col) = screen.cursor_position_report();
                Some(format!("\x1b[{row};{col}R"))
            }
            (b"5", b"", b'n') => Some("\x1b[0n".to_string()),
            (b"" | b"0", b"", b'c') => Some("\x1b[?62c".to_string()),
            (b">", b"", b'c') => Some("\x1b[>1;1;0c".to_string()),
            (b"18", b"", b't') => Some(format!("\x1b[8;{};{}t", screen.rows, screen.cols)),
            (b"14", b"", b't') => Some(format!("\x1b[4;{};{}t", screen.rows * 16, screen.cols * 8)),
            (b"16", b"", b't') => Some("\x1b[6;16;8t".to_string()),
            (b"", b"", b'u') => Some("\x1b[?0u".to_string()),
            _ => None,
        };
        if let Some(response) = response {
            responses.extend_from_slice(response.as_bytes());
        }
        pos = end;
    }
    responses
}

fn probe_absorb_chunk<W: std::io::Write>(
    transcript: &mut Vec<u8>,
    live_screen: &mut Screen,
    query_tail: &mut Vec<u8>,
    writer: &mut W,
    chunk: &[u8],
) {
    live_screen.feed(&String::from_utf8_lossy(chunk));
    let mut window = std::mem::take(query_tail);
    let new_start = window.len();
    window.extend_from_slice(chunk);
    let responses = probe_query_responses(&window, new_start, live_screen);
    if !responses.is_empty() {
        let _ = writer.write_all(&responses);
        let _ = writer.flush();
    }
    let keep_from = window.len().saturating_sub(32);
    *query_tail = window[keep_from..].to_vec();
    transcript.extend_from_slice(chunk);
}

fn probe_paste_into_composer(harness: &str, label: &str, text: &str) -> Vec<u8> {
    use std::io::{Read, Write};

    let pair =
        crate::agent::spawn::open_pty_pair(PROBE_ROWS, PROBE_COLS).expect("open a ConPTY pair");
    let command = CommandBuilder::new(harness);
    let mut child = pair
        .slave
        .spawn_command(command)
        .expect("spawn the agent CLI");
    drop(pair.slave);
    let master = pair.master;
    let mut writer = master.take_writer().expect("PTY writer");
    let mut reader = master.try_clone_reader().expect("PTY reader");

    let (tx, rx) = mpsc::channel();
    let reader_thread = std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 || tx.send(buffer[..count].to_vec()).is_err() {
                break;
            }
        }
    });

    const STARTUP_BUDGET: Duration = Duration::from_secs(60);
    const QUIET: Duration = Duration::from_millis(1_500);
    let mut transcript = Vec::new();
    let startup_deadline = Instant::now() + STARTUP_BUDGET;
    let mut last_output: Option<Instant> = None;
    let mut live_screen = Screen::new(PROBE_ROWS.into(), PROBE_COLS.into());
    let mut query_tail: Vec<u8> = Vec::new();
    loop {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(bytes) => {
                probe_absorb_chunk(
                    &mut transcript,
                    &mut live_screen,
                    &mut query_tail,
                    &mut writer,
                    &bytes,
                );
                last_output = Some(Instant::now());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if last_output.is_some_and(|at| at.elapsed() >= QUIET) {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                panic!(
                    "{harness} exited before its composer settled ({} bytes read); \
                     is it installed and authenticated? Tail: {:?}",
                    transcript.len(),
                    String::from_utf8_lossy(&transcript[transcript.len().saturating_sub(400)..])
                );
            }
        }
        if Instant::now() >= startup_deadline {
            panic!(
                "{harness} never went quiet for {QUIET:?} within {STARTUP_BUDGET:?} \
                 ({} bytes read, first output seen: {}), so the paste would be \
                 measured mid-redraw. Raise the budget or capture a later transcript. \
                 Tail: {:?}",
                transcript.len(),
                last_output.is_some(),
                String::from_utf8_lossy(&transcript[transcript.len().saturating_sub(400)..])
            );
        }
    }

    writer
        .write_all(format!("\x1b[200~{text}\x1b[201~").as_bytes())
        .expect("stage the bracketed paste");
    writer.flush().expect("flush the staged paste");

    const PASTE_BUDGET: Duration = Duration::from_secs(20);
    let paste_deadline = Instant::now() + PASTE_BUDGET;
    let mut paste_settled = Instant::now();
    while Instant::now() < paste_deadline && paste_settled.elapsed() < QUIET {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(bytes) => {
                probe_absorb_chunk(
                    &mut transcript,
                    &mut live_screen,
                    &mut query_tail,
                    &mut writer,
                    &bytes,
                );
                paste_settled = Instant::now();
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    eprintln!(
        "probe_paste_into_composer({harness} / {label}): {} bytes after staging the paste",
        transcript.len()
    );
    if let Ok(dir) = std::env::var("CODEX_PASTE_PROBE_TRANSCRIPT_DIR") {
        let stem = std::path::Path::new(harness)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("harness");
        let path = std::path::Path::new(&dir).join(format!("{stem}-{label}.bin"));
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(error) = std::fs::write(&path, &transcript) {
            eprintln!(
                "probe: could not write transcript {}: {error}",
                path.display()
            );
        } else {
            eprintln!("probe: transcript written to {}", path.display());
        }
    }

    let _ = child.kill();
    drop(writer);
    drop(master);
    reader_thread.join().unwrap();
    transcript
}
