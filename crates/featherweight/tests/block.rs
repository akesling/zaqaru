//! A container run as a Block of a featherweight assembly, through the
//! runtime published on crates.io.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use featherweight_runtime::{AssemblyDef, BlockState, Runtime, RuntimeConfig, ScriptedStdio, Stdio};

/// A program that forks, talks to its child through a pipe, opens a file
/// that is not there, and chooses its own exit status: enough of a process
/// tree to be more than a hello.
const PROGRAM: &str = r#"
#include <stdio.h>
#include <unistd.h>
#include <sys/wait.h>
int main(void) {
    int fd[2];
    pipe(fd);
    if (fork() == 0) {
        write(fd[1], "from the child", 14);
        _exit(4);
    }
    close(fd[1]);
    char text[32] = {0};
    read(fd[0], text, sizeof text - 1);
    int status;
    wait(&status);
    printf("%s, which exited %d\n", text, WEXITSTATUS(status));
    printf("open of a missing file: %s\n", fopen("/etc/nothing-here", "r") ? "succeeded" : "failed");
    return 7;
}
"#;

/// The program, compiled on the host and baked into a container module.
fn container() -> Vec<u8> {
    let workspace = std::env::temp_dir().join(format!("zaqaru-featherweight-{}", std::process::id()));
    let root = workspace.join("root");
    std::fs::create_dir_all(&root).expect("mkdir");
    let source = workspace.join("program.c");
    std::fs::write(&source, PROGRAM).expect("write the source");
    let built = std::process::Command::new("gcc")
        .args(["-O1", "-static", "-fcf-protection=none", "-fno-stack-protector", "-fno-asynchronous-unwind-tables", "-o"])
        .arg(root.join("init"))
        .arg(&source)
        .output()
        .expect("run gcc");
    assert!(built.status.success(), "{}", String::from_utf8_lossy(&built.stderr));
    let baked = image::bake_directory(&root).expect("bake");
    let guest = bake::Guest::build().expect("build the guest");
    let module: PathBuf = workspace.join("container.wasm");
    bake::link(&baked, &guest, &module).expect("link");
    let bytes = std::fs::read(&module).expect("read the module");
    let _ = std::fs::remove_dir_all(&workspace);
    bytes
}

#[tokio::test(flavor = "multi_thread")]
async fn a_container_runs_as_a_block_a_turn_at_a_time() {
    let bytes = tokio::task::spawn_blocking(container).await.expect("build");
    let engine = zaqaru_featherweight::Engine::new().expect("engine");
    let prepared = {
        let engine = Arc::clone(&engine);
        tokio::task::spawn_blocking(move || engine.prepare(&bytes)).await.expect("join").expect("prepare")
    };
    let manifest = String::from_utf8(featherweight_runtime::WasmBlockDriver::manifest(&*prepared).expect("manifest"))
        .expect("utf-8");
    assert!(manifest.contains(r#""serialization":"application/cbor""#), "{manifest}");

    let stdio = ScriptedStdio::default();
    let provided = stdio.clone();
    let mut config = RuntimeConfig::new(tokio::runtime::Handle::current())
        .with_stdio_provider(Arc::new(move |_| Some(Arc::new(provided.clone()) as Arc<dyn Stdio>)));
    config.register_artifact("zaqaru:program", prepared);
    let runtime = Runtime::new(config);
    let def = AssemblyDef::from_str(
        r#"{"assembly": "z", "blocks": {"c": {"artifact": "zaqaru:program", "stdio": "host"}}, "public": "c"}"#,
    )
    .expect("the assembly");
    let assembly = runtime
        .instantiate_async(&def, HashMap::new(), ".".as_ref())
        .await
        .expect("instantiate");
    tokio::time::timeout(Duration::from_secs(300), assembly.wait_public_terminal())
        .await
        .expect("the container did not finish");

    let block = assembly.public_cell();
    assert_eq!(block.state(), BlockState::Stopped);
    assert_eq!(block.exit_code(), 7);
    assert_eq!(
        stdio.output(),
        "from the child, which exited 4\nopen of a missing file: failed\n"
    );
    // The cost, in the container's own unit beside the runtime's.
    let usage = block.usage();
    let retired = usage.counters.get("retired").expect("a retired count");
    assert_eq!(retired.unit, "x86 instructions");
    assert!(retired.value > 10_000, "{retired:?}");
    assert!(usage.counters.get("turns").expect("a turn count").value >= 1);
    assert!(usage.peak_linear_memory_bytes.unwrap_or(0) > 64 << 20, "{usage:?}");
    let _ = assembly.shutdown(Duration::from_secs(5)).await;
}
