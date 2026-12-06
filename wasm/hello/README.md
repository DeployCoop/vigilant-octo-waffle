# wasm-hello — the first real module for the wasm studio

A minimal Spin HTTP hello-world in Rust. It exists so the first
real module deploy through the wasm studio is provable end to end:
build it, push it to the kind local registry, deploy it from the
studio, curl it.

## What it is

- One Spin component (`spin.toml`, manifest version 2), one HTTP
  trigger on route `/...`, one handler (`src/lib.rs`) that answers
  every request with a plain-text hello.
- Rust, `spin-sdk =3.0.1`, built with Spin CLI 2.7.0 for
  `wasm32-wasip1`. The stock `http-rust` template of Spin 2.7.0
  builds for `wasm32-wasi`; current Rust toolchains no longer ship
  that target (renamed to `wasm32-wasip1` in Rust 1.84, removed
  entirely later), so the manifest targets `wasm32-wasip1` instead
  — same WASI 0.1 ABI, renamed target. Verified with rustc
  1.100.1 in the sandbox (see below).
- No outbound hosts, no files, no key-value store — the smallest
  thing that exercises the whole path.

## Build and push

```sh
./build.sh
```

That installs the Spin CLI 2.7.0 if needed (pinned release,
sha256-verified per arch — the Hubble pattern in
`src/k3s_cni.sh`), checks for cargo and the `wasm32-wasip1`
target, runs `spin build`, and pushes to the kind local registry:

```
localhost:5001/wasm/wasm-hello:v1.0.0
```

The push uses `--insecure` (plain HTTP: the kind registry has no
TLS) and the script then verifies the tag on the same
`/v2/wasm/wasm-hello/tags/list` endpoint the studio queries before
deploying. It needs a registry listening on `localhost:5001` and
fails plainly when there is none.

## Deploy

Through the wasm studio (service id `wasm-hello`, catalog entry in
`packages/orchestrator/src/wasm.ts`):

```sh
curl -s -X POST http://localhost:3000/api/wasm/deploy \
  -H 'Content-Type: application/json' \
  -d '{"serviceId": "wasm-hello", "namespace": "default"}'
```

The studio applies a Deployment with
`runtimeClassName: wasmtime-spin-v2`, image
`localhost:5001/wasm/wasm-hello:v1.0.0`, container port 8083, and
waits until the Deployment is Available. Then:

```sh
curl http://localhost:8083/
# Hello from wasm-hello, running on SpinKube (wasmtime-spin-v2).
```

(The port-forward / Service port depends on how the cluster is
reached; the Service the studio creates is `wasm-hello:8083`.)

## What was verified where

- Spin CLI install path (download, sha256 pin, `spin --version`
  `2.7.0`): verified in the sandbox, 2026-12-06.
- `spin build` producing `wasm_hello.wasm`: verified in the
  sandbox with rustc 1.100.1 + `wasm32-wasip1` (see "Module size"
  below). The sandbox has no Rust toolchain by default — the one
  used here was installed ad hoc with rustup (minimal profile) and
  is NOT part of this repo; on the operator's machine, install a
  toolchain and the `wasm32-wasip1` target (`rustup target add
  wasm32-wasip1`) or let `build.sh` add the target if rustup is
  present.
- Registry push + studio deploy: NOT verifiable in the sandbox
  (no kind cluster, no local registry, no kubectl, no docker).
  The first push happens on the operator's machine with the
  registry up (`./build.sh` from this directory); the first deploy
  happens on the cluster with SpinKube installed
  (`src/spin-operator.sh` + `src/runtime-class-manager.sh`).

## Module size

Measured by `spin build` in the sandbox, 2026-12-06 (rustc
1.100.1, Spin CLI 2.7.0, `spin-sdk =3.0.1`):

- Component `.wasm`: 310,825 bytes (0.3 MB) —
  `target/wasm32-wasip1/release/wasm_hello.wasm`.
- Catalog `binarySizeMb` in `packages/orchestrator/src/wasm.ts`:
  0.3, set from that measured size, not declared.
- The component was also run live in the sandbox (`spin up`,
  2026-12-06): `GET /` and `GET /hello/world` both returned
  HTTP 200 with the hello body. That proves the module is a
  working Spin app; the registry push and the studio deploy still
  need a real cluster (above).
