use std::path::PathBuf;

use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};
use zevan_core::{DataPaths, start_gateway, token_suffix};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let data_dir = parse_data_dir_arg();
    let paths = DataPaths::resolve(data_dir.clone())?;
    paths.ensure_dirs()?;

    let file_appender = tracing_appender::rolling::daily(&paths.logs_dir, "zevan.log");
    let (non_blocking, _guard) = tracing_appender::non_blocking(file_appender);

    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .with(fmt::layer().with_target(false))
        .with(fmt::layer().with_ansi(false).with_writer(non_blocking))
        .init();

    let gw = start_gateway(data_dir).await?;
    let snap = gw.state.current_snapshot();
    let default_entry_suffix = snap
        .config
        .data
        .entry_tokens
        .first()
        .map(|t| token_suffix(&t.token));
    let ui_base_url = format!("http://127.0.0.1:{}/ui/", gw.listen_addr.port());

    // Log only redacted token suffix and token-free base URLs.
    tracing::info!("zevan started, listening on http://{}", gw.listen_addr);
    tracing::info!("MCP entry URL: {}", gw.mcp_entry_url);
    if let Some(suffix) = default_entry_suffix {
        tracing::info!("entry token suffix: {suffix} (see config file or Web UI for full token)");
    } else {
        tracing::info!("no entry token created yet; generate one in the Web UI Access Tokens page");
    }
    tracing::info!("Web UI URL: {ui_base_url}");
    println!(
        "Web UI quick link (terminal only, not written to logs): {}",
        gw.admin_ui_url
    );

    tokio::signal::ctrl_c().await?;
    tracing::info!("shutdown signal received; stopping all upstream instances and exiting...");
    gw.shutdown().await;
    Ok(())
}

fn parse_data_dir_arg() -> Option<PathBuf> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--data-dir" {
            return args.next().map(PathBuf::from);
        }
        if let Some(rest) = arg.strip_prefix("--data-dir=") {
            return Some(PathBuf::from(rest));
        }
    }
    None
}
