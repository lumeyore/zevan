use std::path::PathBuf;

use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};
use zevan_core::{
    config::{DataPaths, token_suffix},
    start_gateway,
};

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

    // 日志仅输出脱敏尾号与无令牌基础地址
    tracing::info!("zevan 已启动，监听地址: http://{}", gw.listen_addr);
    tracing::info!("MCP 入口地址: {}", gw.mcp_entry_url);
    if let Some(suffix) = default_entry_suffix {
        tracing::info!("入口令牌尾号: {suffix}（完整令牌见配置文件或管理台）");
    } else {
        tracing::info!("当前尚未创建客户端接入令牌，可在管理台「访问令牌」页面生成");
    }
    tracing::info!("管理面板地址: {ui_base_url}");
    println!(
        "管理面板快捷入口（仅终端显示，未写入日志文件）: {}",
        gw.admin_ui_url
    );

    tokio::signal::ctrl_c().await?;
    tracing::info!("收到退出信号，正在停止所有上游实例并关闭服务...");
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
