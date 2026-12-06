use spin_sdk::http::{IntoResponse, Request, Response};
use spin_sdk::http_component;

/// Minimal Spin HTTP component: the first real module for the wasm
/// studio. Answers every request with a plain-text hello; no
/// outbound hosts are allowed (see spin.toml).
/// (Stock `http-rust` template handler from Spin 2.7.0, body text
/// changed to identify the module and its runtime.)
#[http_component]
fn handle_wasm_hello(req: Request) -> anyhow::Result<impl IntoResponse> {
    println!("Handling request to {:?}", req.header("spin-full-url"));
    Ok(Response::builder()
        .status(200)
        .header("content-type", "text/plain")
        .body("Hello from wasm-hello, running on SpinKube (wasmtime-spin-v2).\n")
        .build())
}
