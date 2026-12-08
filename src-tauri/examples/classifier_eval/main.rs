#[cfg(any(debug_assertions, feature = "dev-tools"))]
mod app;

#[cfg(any(debug_assertions, feature = "dev-tools"))]
fn main() {
    app::main();
}

#[cfg(not(any(debug_assertions, feature = "dev-tools")))]
fn main() {
    eprintln!("classifier_eval needs a debug build or --features dev-tools: cargo run --example classifier_eval -- <command>");
    std::process::exit(2);
}
