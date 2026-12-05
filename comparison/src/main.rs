use serde_json::{json, Value};
use std::{env, fs, io::{Read, Write}, path::{Path, PathBuf}, process::Command,
          thread, time::{Duration, SystemTime, UNIX_EPOCH}};
use tao::{dpi::LogicalSize, event::{Event, WindowEvent}, event_loop::{ControlFlow, EventLoopBuilder}, window::WindowBuilder};
use wry::{WebContext, WebViewBuilder};

type Failure = Box<dyn std::error::Error>;
enum Message { Reply(u64, Value), Close }

fn request(root: &Path, method: &str, args: &Value) -> Result<Value, Failure> {
    let dir = root.join(".adept");
    let address = fs::read_to_string(dir.join("endpoint"))?;
    let token = fs::read_to_string(dir.join("session.key"))?;
    #[cfg(unix)]
    let mut socket = std::os::unix::net::UnixStream::connect(address)?;
    #[cfg(windows)]
    let mut socket = fs::OpenOptions::new().read(true).write(true).open(address)?;
    writeln!(socket, "{}", json!({"token":token,"method":method,"args":args}))?;
    let mut bytes = Vec::new();
    socket.read_to_end(&mut bytes)?;
    let reply: Value = serde_json::from_slice(&bytes)?;
    if reply["ok"] == true { Ok(reply["value"].clone()) } else { Err(reply["error"].to_string().into()) }
}

fn main() -> Result<(), Failure> {
    let root = PathBuf::from(env::var("ADEPT_PROJECT")?);
    let dist = PathBuf::from(env::var("ADEPT_DIST")?);
    let profile = PathBuf::from(env::var("ADEPT_PROFILE")?);
    let probe = env::var("ADEPT_PROBE_FILE").ok();
    let node = env::var("ADEPT_NODE").unwrap_or_else(|_| "node".into());
    let startup = Command::new(node).arg(dist.join("cli.mjs")).arg("ping").arg(&root).output()?;
    if !startup.status.success() { return Err(String::from_utf8_lossy(&startup.stderr).into_owned().into()); }
    let daemon: Value = serde_json::from_slice(&startup.stdout)?;
    let event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new().with_title("ADEPT Science").with_inner_size(LogicalSize::new(1090,760)).build(&event_loop)?;
    let mut context = WebContext::new(Some(profile));
    let url = url::Url::from_file_path(dist.join("index.html")).map_err(|_| "Invalid asset path")?.to_string();
    let allowed = url.clone();
    let builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(&url)
        .with_navigation_handler(move |uri| uri == allowed)
        .with_initialization_script(include_str!("../bridge.js"))
        .with_ipc_handler(move |message| {
            let Ok(msg) = serde_json::from_str::<Value>(message.body()) else { return };
            let (Some(id), Some(method)) = (msg["id"].as_u64(), msg["method"].as_str()) else { return };
            let method=method.to_owned();
            let (root,proxy,probe,daemon)=(root.clone(),proxy.clone(),probe.clone(),daemon.clone());
            thread::spawn(move || {
                let result: Result<Value,Failure>=(||{
                    match method.as_str() {
                        "trial/ready" => Ok(if probe.is_some(){json!({"ready":SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
                            "mode":env::var("ADEPT_PROBE_MODE")?,"daemon":daemon})}else{Value::Null}),
                        "trial/finish" => {
                            let file=probe.ok_or("No active trial")?;
                            fs::write(&file,serde_json::to_vec(&msg["args"][0])?)?;
                            for _ in 0..300 {if Path::new(&(file.clone()+".ack")).exists(){break;}thread::sleep(Duration::from_millis(20));}
                            let _=proxy.send_event(Message::Close);Ok(Value::Null)
                        }
                        "inspect"|"notebook"|"evidence"|"demo"|"accept"|"reject"|"job"|"load"|"cancel"|"lines" =>
                            request(&root,&method,&msg["args"]),
                        _ => Err("Unsupported operation".into()),
                    }
                })();
                let reply=match result{Ok(value)=>json!({"ok":true,"value":value}),Err(e)=>json!({"ok":false,"error":e.to_string()})};
                let _=proxy.send_event(Message::Reply(id,reply));
            });
        });
    #[cfg(target_os="linux")]
    let view = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("GTK container missing")?)?
    };
    #[cfg(not(target_os="linux"))]
    let view=builder.build(&window)?;
    event_loop.run(move |event,_,control|{
        *control=ControlFlow::Wait;
        match event {
            Event::UserEvent(Message::Reply(id,response)) => {let _=view.evaluate_script(&format!("window.adeptReply({id},{response})"));},
            Event::UserEvent(Message::Close) | Event::WindowEvent{event:WindowEvent::CloseRequested,..}=>*control=ControlFlow::Exit,
            _=>{}
        }
        let _=&window;
    });
}
