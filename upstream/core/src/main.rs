use clap::{CommandFactory, Parser, Subcommand};
use std::sync::Arc;

mod pcm_wav;

#[derive(Parser)]
#[command(
    name = "opencode-voice-input-core",
    version,
    about = "Local voice dictation core for OpenCode (TinyASR / Speech Studio GigaAM, Hex-compatible local API)"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Run the local dictation daemon; OpenCode Desktop finds it through %APPDATA%\hex\local-api.json
    Serve,
    /// Transcribe a 16 kHz mono PCM16 WAV from stdin using local Russian TinyASR
    Transcribe,
    /// Print the effective configuration and paths
    PrintConfig,
    /// Manage speech models
    Models {
        #[command(subcommand)]
        command: ModelsCommand,
    },
}

#[derive(Subcommand)]
enum ModelsCommand {
    /// Show installed models
    List,
    /// Download the model pack from Hugging Face (TelegramMessenger/TinyASR)
    Install,
}

fn main() {
    let cli = Cli::parse();
    match run(cli) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("[ERROR] {error:#}");
            std::process::exit(1);
        }
    }
}

fn build_engine(cfg: &opencode_voice_input_core::config::Config) -> anyhow::Result<Arc<dyn opencode_voice_input_core::engine::Engine>> {
    use opencode_voice_input_core::config;
    use opencode_voice_input_core::engine;
    use opencode_voice_input_core::models;
    match cfg.engine.as_str() {
        "tinyasr" => {
            let dir = config::models_dir();
            let paths = models::model_paths(&dir, &cfg.tinyasr.pack);
            if !paths.asr.is_file() || !paths.vad.is_file() {
                anyhow::bail!(
                    "tinyasr model `{}` is not installed in {} — run: opencode-voice-input-core models install",
                    cfg.tinyasr.pack,
                    dir.display()
                );
            }
            let engine = engine::tiny::TinyAsrEngine::new(&paths, &cfg.language)?;
            Ok(Arc::new(engine))
        }
        "speech-studio" => Ok(Arc::new(engine::speech_studio::SpeechStudioEngine::new(
            cfg.speech_studio.url.clone(),
        ))),
        other => anyhow::bail!("unknown engine `{other}` in config (use \"tinyasr\" or \"speech-studio\")"),
    }
}

fn run(cli: Cli) -> anyhow::Result<()> {
    use opencode_voice_input_core::{api, config, models};
    let Some(command) = cli.command else {
        Cli::command().print_help()?;
        println!();
        return Ok(());
    };
    match command {
        Command::Transcribe => {
            use anyhow::Context;
            use std::io::{self, Write};

            let samples = pcm_wav::read_pcm_wav(io::stdin().lock()).context("reading WAV from stdin")?;
            let paths = models::model_paths(&config::models_dir(), "en-ru-uk");
            let engine = opencode_voice_input_core::engine::tiny::TinyAsrEngine::new(&paths, "ru")?;
            let text = engine.transcribe(&samples);
            io::stdout().lock().write_all(text.as_bytes())?;
            Ok(())
        }
        Command::Serve => {
            let cfg = config::load_or_create()?;
            let engine = build_engine(&cfg)?;
            let token = uuid::Uuid::new_v4().simple().to_string();
            let state = api::ApiState::new(engine, token.clone());
            let endpoint = config::endpoint_path();
            let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
                let port = listener.local_addr()?.port();
                api::write_endpoint(&endpoint, port, &token)?;
                state.spawn_watchdog();
                eprintln!(
                    "[OK] opencode-voice-input core listening on 127.0.0.1:{port} -> {}",
                    endpoint.display()
                );
                let served = axum::serve(listener, api::router(state))
                    .with_graceful_shutdown(async {
                        let _ = tokio::signal::ctrl_c().await;
                    })
                    .await;
                api::remove_endpoint(&endpoint, &token);
                served?;
                Ok::<(), anyhow::Error>(())
            })
        }
        Command::PrintConfig => {
            let cfg = config::load_or_create()?;
            println!("{}", serde_json::to_string_pretty(&cfg)?);
            println!("config: {}", config::config_path().display());
            println!("models: {}", config::models_dir().display());
            println!("endpoint: {}", config::endpoint_path().display());
            Ok(())
        }
        Command::Models { command } => {
            let cfg = config::load_or_create()?;
            let dir = config::models_dir();
            let paths = models::model_paths(&dir, &cfg.tinyasr.pack);
            match command {
                ModelsCommand::List => {
                    println!("models dir: {}", dir.display());
                    println!("pack: {}", cfg.tinyasr.pack);
                    println!(
                        "asr: {} ({})",
                        paths.asr.display(),
                        if paths.asr.is_file() { "installed" } else { "missing" }
                    );
                    println!(
                        "vad: {} ({})",
                        paths.vad.display(),
                        if paths.vad.is_file() { "installed" } else { "missing" }
                    );
                    Ok(())
                }
                ModelsCommand::Install => {
                    eprintln!("downloading tinyasr pack `{}`...", cfg.tinyasr.pack);
                    let installed = models::install(&dir, &cfg.tinyasr.pack)?;
                    println!("asr: {}", installed.asr.display());
                    println!("vad: {}", installed.vad.display());
                    Ok(())
                }
            }
        }
    }
}
