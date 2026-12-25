use super::read_command_output;
use crate::engine::{CancelToken, ExecError};
use process_wrap::tokio::{ChildWrapper, CommandWrap};
use std::process::ExitStatus;
use std::time::Duration;
use tokio::process::Command;

// Also clean up when the engine drops a running future without polling cancellation.
struct RunningTree {
    child: Box<dyn ChildWrapper>,
    armed: bool,
}

impl Drop for RunningTree {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.child.start_kill();
        }
    }
}

pub(crate) async fn run(
    cmd: Command,
    name: &str,
    timeout_ms: u64,
    cancel: CancelToken,
) -> Result<(ExitStatus, String, String), ExecError> {
    cancel.check()?;
    let mut cmd = CommandWrap::from(cmd);
    #[cfg(windows)]
    {
        use process_wrap::tokio::{CreationFlags, JobObject};
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.wrap(CreationFlags(CREATE_NO_WINDOW)).wrap(JobObject);
    }
    #[cfg(unix)]
    cmd.wrap(process_wrap::tokio::ProcessGroup::leader());

    let child = cmd
        .spawn()
        .map_err(|e| ExecError::Runtime(format!("无法启动命令「{name}」：{e}")))?;
    let mut tree = RunningTree { child, armed: true };
    let stdout = tree.child.stdout().take().expect("piped stdout");
    let stderr = tree.child.stderr().take().expect("piped stderr");

    // Wait for the command and both pipes, not an independent build daemon.
    // Descendants holding a pipe open must still respect cancellation and timeout.
    let result = tokio::select! {
        result = async {
            tokio::try_join!(
                tree.child.inner_mut().wait(),
                read_command_output(stdout),
                read_command_output(stderr),
            )
        } => result.map_err(|e| ExecError::Runtime(format!("等待命令或读取输出失败：{e}"))),
        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) =>
            Err(ExecError::Runtime(format!("命令执行超时 ({timeout_ms} ms)"))),
        _ = cancel.cancelled() => Err(ExecError::Cancelled),
    };
    if let Err(reason) = &result {
        if let Err(e) = tree.child.start_kill() {
            return Err(ExecError::Runtime(format!(
                "{}；终止命令进程树失败：{e}",
                reason.message()
            )));
        }
        let _ = tree.child.inner_mut().wait().await;
    }
    tree.armed = false;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    fn python(script: &str) -> Command {
        let mut cmd = Command::new(if cfg!(windows) { "python" } else { "python3" });
        cmd.args(["-c", script])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd
    }

    #[tokio::test]
    async fn normal_exit_returns_both_pipes() {
        let cmd = python("import sys; print('ok'); print('note', file=sys.stderr)");
        let (status, out, err) = run(cmd, "python", 5000, CancelToken::new()).await.unwrap();
        assert!(status.success());
        assert_eq!((out.as_str(), err.as_str()), ("ok", "note"));
    }

    async fn check_tree(cancel_early: bool) {
        let marker = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut cmd = python(
            r#"
import subprocess, sys, time
subprocess.Popen([sys.executable, '-c', '''
import sys, time, pathlib
p = pathlib.Path(sys.argv[1])
p.write_text("started")
time.sleep(2)
p.write_text("leaked")
''', sys.argv[1]])
if sys.argv[2] == 'wait':
    time.sleep(5)
"#,
        );
        cmd.arg(&marker)
            .arg(if cancel_early { "wait" } else { "exit" });
        let cancel = CancelToken::new();
        let token = cancel.clone();
        let task = tokio::spawn(run(
            cmd,
            "python",
            if cancel_early { 10000 } else { 1200 },
            token,
        ));
        for _ in 0..100 {
            if marker.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if cancel_early {
            cancel.cancel();
        }
        let result = task.await.unwrap();
        tokio::time::sleep(Duration::from_millis(2200)).await;
        let state = std::fs::read_to_string(&marker).unwrap();
        std::fs::remove_file(marker).unwrap();
        assert_eq!(state, "started");
        if cancel_early {
            assert!(matches!(result, Err(ExecError::Cancelled)));
        } else {
            assert!(
                matches!(result, Err(ExecError::Runtime(ref s)) if s.contains("1200 ms")),
                "{result:?}"
            );
        }
    }

    #[tokio::test]
    async fn timeout_stops_descendant_holding_pipes_after_parent_exit() {
        check_tree(false).await;
    }

    #[tokio::test]
    async fn cancel_stops_parent_and_descendant() {
        check_tree(true).await;
    }
}
