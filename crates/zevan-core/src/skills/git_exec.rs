//! Bounded Git subprocess execution with concurrent pipe draining and process-tree cleanup.

use std::{pin::Pin, process::Stdio, time::Duration};

#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
#[cfg(windows)]
use process_wrap::tokio::{CreationFlags, JobObject};
use tokio::io::{AsyncRead, AsyncReadExt};
#[cfg(windows)]
use windows::Win32::System::Threading::CREATE_NO_WINDOW as WIN32_CREATE_NO_WINDOW;

pub(crate) const GIT_CMD_TIMEOUT: Duration = Duration::from_secs(35);
pub(crate) const GIT_READONLY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug)]
pub(crate) enum GitExecError {
    SpawnUnavailable(String),
    CommandFailed(String),
}

fn build_git_tokio_command(args: &[&str]) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env(
            "GIT_SSH_COMMAND",
            "ssh -o BatchMode=yes -o ConnectTimeout=15",
        );
    }
    cmd
}

/// Retains bounded pipe bytes and drains the stream before reporting output overflow.
async fn read_pipe_bounded<R: AsyncRead + Unpin>(
    mut pipe: R,
    max_bytes: usize,
) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    let mut exceeded = false;
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        let take = n.min(max_bytes.saturating_sub(out.len()));
        out.extend_from_slice(&buf[..take]);
        exceeded |= take < n;
    }
    if exceeded {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("git output exceeds the {max_bytes}-byte limit"),
        ));
    }
    Ok(out)
}

/// Collects a pipe task and propagates incomplete output or task failure.
async fn collect_pipe_output(
    task: Option<tokio::task::JoinHandle<std::io::Result<Vec<u8>>>>,
    stream: &str,
) -> Result<Vec<u8>, GitExecError> {
    let Some(task) = task else {
        return Ok(Vec::new());
    };
    task.await
        .map_err(|err| {
            GitExecError::CommandFailed(format!("git {stream} reader task failed: {err}"))
        })?
        .map_err(|err| GitExecError::CommandFailed(format!("failed reading git {stream}: {err}")))
}

fn spawn_wrapped_git(args: &[&str]) -> Result<Box<dyn ChildWrapper>, GitExecError> {
    let cmd = build_git_tokio_command(args);
    let mut wrap = CommandWrap::from(cmd);
    #[cfg(windows)]
    {
        wrap.wrap(CreationFlags(WIN32_CREATE_NO_WINDOW));
        wrap.wrap(JobObject);
    }
    #[cfg(unix)]
    {
        wrap.wrap(ProcessGroup::leader());
    }
    wrap.wrap(KillOnDrop);
    wrap.spawn()
        .map_err(|err| GitExecError::SpawnUnavailable(format!("git binary unavailable: {err}")))
}

/// Runs a `git` command asynchronously with concurrent pipe draining and full process-tree kill on timeout.
pub(crate) async fn run_git_bounded_async(
    args: &[&str],
    timeout: Duration,
) -> Result<Vec<u8>, GitExecError> {
    let mut child = spawn_wrapped_git(args)?;
    let stdout_task = child
        .stdout()
        .take()
        .map(|pipe| tokio::spawn(read_pipe_bounded(pipe, MAX_GIT_OUTPUT_BYTES)));
    let stderr_task = child
        .stderr()
        .take()
        .map(|pipe| tokio::spawn(read_pipe_bounded(pipe, MAX_GIT_OUTPUT_BYTES)));

    let wait_res = tokio::time::timeout(timeout, child.wait()).await;
    let status = match wait_res {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            let _ = Pin::from(child.kill()).await;
            if let Some(h) = stdout_task {
                h.abort();
            }
            if let Some(h) = stderr_task {
                h.abort();
            }
            return Err(GitExecError::CommandFailed(format!(
                "failed waiting for git process: {err}"
            )));
        }
        Err(_) => {
            let _ = Pin::from(child.kill()).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            if let Some(h) = stdout_task {
                h.abort();
            }
            if let Some(h) = stderr_task {
                h.abort();
            }
            return Err(GitExecError::CommandFailed(
                "git command timed out".to_string(),
            ));
        }
    };

    let (stdout, stderr_bytes) = tokio::join!(
        collect_pipe_output(stdout_task, "stdout"),
        collect_pipe_output(stderr_task, "stderr"),
    );
    let stdout = stdout?;
    let stderr_bytes = stderr_bytes?;
    if status.success() {
        Ok(stdout)
    } else {
        let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        Err(GitExecError::CommandFailed(if stderr.is_empty() {
            format!("git exited with status {status}")
        } else {
            stderr
        }))
    }
}

/// Runs a `git` command synchronously with bounded timeout, pipe draining, and process-tree cleanup.
pub(crate) fn run_git_bounded_with_timeout(
    args: &[&str],
    timeout: Duration,
) -> Result<Vec<u8>, GitExecError> {
    let owned_args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let run_on_current = move || -> Result<Vec<u8>, GitExecError> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|err| {
                GitExecError::CommandFailed(format!("failed to create git runtime: {err}"))
            })?;
        let refs: Vec<&str> = owned_args.iter().map(String::as_str).collect();
        rt.block_on(run_git_bounded_async(&refs, timeout))
    };

    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(run_on_current)
            .join()
            .map_err(|_| GitExecError::CommandFailed("git worker thread panicked".to_string()))?
    } else {
        run_on_current()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn pipe_read_preserves_empty_within_limit_and_exact_limit_output() {
        for (limit, size) in [(64, 0), (64, 63), (64, 64), (0, 0)] {
            let expected = vec![0xff; size];
            let mut input = expected.as_slice();
            let actual = read_pipe_bounded(&mut input, limit).await.unwrap();
            assert_eq!(actual, expected);
            assert!(input.is_empty());
        }
    }

    #[tokio::test]
    async fn pipe_read_reports_overflow_after_draining_the_entire_tail() {
        let mut input = vec![b'x'; 124];
        let tail = b".agents/skills/late/SKILL.md\0";
        let start = input.len() - tail.len();
        input[start..].copy_from_slice(tail);
        let (mut writer, reader) = tokio::io::duplex(16);
        let write_task = tokio::spawn(async move {
            writer.write_all(&input).await?;
            writer.shutdown().await
        });
        let error = read_pipe_bounded(reader, 64).await.unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("64-byte limit"));
        write_task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn pipe_output_collection_propagates_overflow_and_read_errors() {
        for stream in ["stdout", "stderr"] {
            let output =
                tokio::spawn(async { read_pipe_bounded(vec![b'x'; 124].as_slice(), 64).await });
            let error = collect_pipe_output(Some(output), stream).await.unwrap_err();
            assert!(matches!(error, GitExecError::CommandFailed(message)
                if message.contains(stream) && message.contains("64-byte limit")));

            let failed = tokio::spawn(async {
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "injected pipe failure",
                ))
            });
            let error = collect_pipe_output(Some(failed), stream).await.unwrap_err();
            assert!(matches!(error, GitExecError::CommandFailed(message)
                if message.contains(stream) && message.contains("injected pipe failure")));
        }
    }

    #[tokio::test]
    async fn pipe_output_collection_rejects_cancelled_tasks_and_accepts_absent_pipes() {
        let task = tokio::spawn(std::future::pending::<std::io::Result<Vec<u8>>>());
        task.abort();
        let error = collect_pipe_output(Some(task), "stdout").await.unwrap_err();
        assert!(matches!(error, GitExecError::CommandFailed(message)
            if message.contains("stdout reader task failed")));
        assert!(
            collect_pipe_output(None, "stdout")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn git_command_drains_large_stdout_without_pipe_deadlock() {
        let repo = tempfile::tempdir().unwrap();
        // Generate > 32 KiB of stdout via `git init` + `git ls-files` with hundreds of tracked paths.
        if run_git_bounded_async(
            &["init", repo.path().to_str().unwrap()],
            GIT_READONLY_TIMEOUT,
        )
        .await
        .is_err()
        {
            return;
        }
        let mut dir = repo.path().join("many-files-for-pipe-buffer-test");
        dir.push("nested-segment-long-enough-to-fill-pipe");
        std::fs::create_dir_all(&dir).unwrap();
        for idx in 0..450 {
            let p = dir.join(format!("skill-entry-number-{idx:04}-payload.txt"));
            std::fs::write(p, b"ok").unwrap();
        }
        let repo_str = repo.path().to_str().unwrap();
        run_git_bounded_async(&["-C", repo_str, "add", "."], GIT_CMD_TIMEOUT)
            .await
            .unwrap();
        let listed = run_git_bounded_async(&["-C", repo_str, "ls-files", "-z"], GIT_CMD_TIMEOUT)
            .await
            .expect("must not deadlock on >32KB pipe output");
        assert!(listed.len() > 24 * 1024, "len={}", listed.len());
    }
}
